import 'dotenv/config';
import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import { parseFamNotification } from './parser.js';
import { parseWithAI } from './aiParser.js';
import { expireOldOrders, matchOrderForTransaction, withDb } from './store.js';

const app = express();
const API_KEY = process.env.API_KEY || '';
const UPI_ID = process.env.UPI_ID || '';
const MERCHANT_NAME = process.env.MERCHANT_NAME || 'FamStore';
const ORDER_EXPIRY_MINUTES = Number(process.env.ORDER_EXPIRY_MINUTES) || 5;

app.use(cors());
app.use(express.json());

function requireApiKey(req, res, next) {
  if (!API_KEY) {
    return res.status(503).json({ ok: false, error: 'Payment API is not configured' });
  }
  const provided = req.headers['x-api-key'];
  const supplied = Buffer.from(typeof provided === 'string' ? provided : '');
  const expected = Buffer.from(API_KEY);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-api-key' });
  }
  return next();
}

function jsonRoute(handler) {
  return async (req, res, next) => {
    try {
      const { status = 200, body } = await handler(req);
      res.status(status).json(body);
    } catch (error) {
      next(error);
    }
  };
}

app.get(['/', '/health'], jsonRoute(async () => {
  await withDb(() => undefined, { write: false });
  return { body: { ok: true, service: 'famapp-gateway', time: new Date().toISOString() } };
}));

// 1. Create a payment order / session (5-min expiry, expires old PENDING for same deviceId)
app.post('/api/orders', requireApiKey, jsonRoute(async (req) => {
  if (!UPI_ID || UPI_ID === 'yourname@fam') {
    return { status: 503, body: { ok: false, error: 'Merchant UPI ID is not configured' } };
  }
  const { amount, note = '', metadata = {}, uniquePaise = true, deviceId = null } = req.body || {};
  const parsedAmount = Number(amount);

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return { status: 400, body: { ok: false, error: 'Valid positive amount is required' } };
  }

  return withDb((db) => {
    expireOldOrders(db, ORDER_EXPIRY_MINUTES);

    // Expire any previous PENDING session for the same deviceId when user clicks again
    if (deviceId) {
      for (const o of db.orders) {
        if (o.status === 'PENDING' && o.deviceId === deviceId) {
          o.status = 'EXPIRED';
        }
      }
    }

    const baseAmount = Math.round(parsedAmount * 100) / 100;
    let finalAmount = baseAmount;

    if (uniquePaise) {
      const activeAmounts = new Set(
        db.orders.filter((o) => o.status === 'PENDING').map((o) => o.amount.toFixed(2))
      );
      // Use exact baseAmount first; only add unique paise (.01 - .99) if another PENDING session already uses it
      for (let p = 0; p <= 99; p++) {
        const candidate = Math.round((baseAmount + p / 100) * 100) / 100;
        if (!activeAmounts.has(candidate.toFixed(2))) {
          finalAmount = candidate;
          break;
        }
      }
    }

    const orderId = `FAM_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const createdAtMs = Date.now();
    const expiresAt = new Date(createdAtMs + ORDER_EXPIRY_MINUTES * 60 * 1000).toISOString();

    const upiParams = new URLSearchParams({
      pa: UPI_ID,
      pn: MERCHANT_NAME,
      am: finalAmount.toFixed(2),
      cu: 'INR',
      tn: note || orderId,
    });

    const order = {
      orderId,
      sessionId: orderId,
      deviceId,
      baseAmount,
      amount: finalAmount,
      note: note || orderId,
      metadata,
      status: 'PENDING',
      latePayment: false,
      upiLink: `upi://pay?${upiParams.toString()}`,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt,
      paidAt: null,
      transactionId: null,
    };

    db.orders.unshift(order);

    return { status: 201, body: { ok: true, order } };
  });
}));

// 2. Check order / session status (poll this to know "paise aa gaye")
app.get('/api/orders/:orderId', requireApiKey, jsonRoute((req) => withDb((db) => {
  expireOldOrders(db, ORDER_EXPIRY_MINUTES);
  const order = db.orders.find((item) => item.orderId === req.params.orderId);
  if (!order) {
    return { status: 404, body: { ok: false, error: 'Order not found' } };
  }

  return {
    body: {
      ok: true,
      orderId: order.orderId,
      sessionId: order.sessionId || order.orderId,
      status: order.status,
      paid: order.status === 'PAID',
      latePayment: Boolean(order.latePayment),
      baseAmount: order.baseAmount ?? order.amount,
      amount: order.amount,
      expiresAt: order.expiresAt || null,
      paidAt: order.paidAt,
      transactionId: order.transactionId,
    },
  };
})));

app.post('/api/orders/:orderId/cancel', requireApiKey, jsonRoute((req) => withDb((db) => {
  const order = db.orders.find((item) => item.orderId === req.params.orderId);
  if (!order) {
    return { status: 404, body: { ok: false, error: 'Order not found' } };
  }
  if (order.status === 'PAID') {
    return { status: 400, body: { ok: false, error: 'Order is already paid' } };
  }

  if (order.status !== 'CANCELLED') {
    order.status = 'CANCELLED';
    order.cancelledAt = new Date().toISOString();
  }
  return {
    body: {
      ok: true,
      orderId: order.orderId,
      sessionId: order.sessionId || order.orderId,
      status: 'CANCELLED',
    },
  };
})));

app.get('/api/orders', requireApiKey, jsonRoute(() => withDb((db) => {
  expireOldOrders(db, ORDER_EXPIRY_MINUTES);
  return { body: { ok: true, orders: db.orders.slice(0, 50) } };
})));

// 4. Webhook for MacroDroid / Tasker / Android Notification Listener
app.post('/api/webhook/notification', requireApiKey, jsonRoute(async (req) => {
  const { title = '', text = '', packageName = '' } = req.body || {};

  let parsed = parseFamNotification({ title, text });
  if (!parsed) {
    parsed = await parseWithAI({ title, text });
  }
  if (!parsed) {
    return { body: { ok: true, matched: false, reason: 'Notification ignored (not an incoming credit)' } };
  }

  return withDb((db) => {
    expireOldOrders(db, ORDER_EXPIRY_MINUTES);

    const txId = `TX_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const transaction = {
      txId,
      amount: parsed.amount,
      sender: parsed.sender,
      utr: parsed.utr,
      packageName,
      raw: parsed.raw,
      receivedAt: new Date().toISOString(),
      matchedOrderId: null,
    };

    // Match PENDING order first, or recently EXPIRED order (latePayment)
    const matchedOrder = matchOrderForTransaction(db, transaction);

    db.transactions.unshift(transaction);

    return {
      body: {
        ok: true,
        matched: Boolean(matchedOrder),
        latePayment: Boolean(matchedOrder?.latePayment),
        orderId: matchedOrder ? matchedOrder.orderId : null,
        transaction,
      },
    };
  });
}));

app.get('/api/transactions', requireApiKey, jsonRoute(() => withDb(
  (db) => ({ body: { ok: true, transactions: db.transactions.slice(0, 50) } }),
  { write: false },
)));

app.use((error, _req, res, _next) => {
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON' });
  }
  console.error('Gateway request failed:', error.code || error.name);
  return res.status(503).json({ ok: false, error: 'Gateway temporarily unavailable' });
});

export default app;

import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const DATA_DIR = path.resolve('data');
const DB_PATH = path.join(DATA_DIR, 'db.json');

const connectionUrl = process.env.FAMAPP_DATABASE_URL;
const sql = connectionUrl
  ? postgres(connectionUrl, { ssl: 'verify-full', prepare: false, max: 2, connect_timeout: 8, idle_timeout: 20 })
  : null;

function readLocalDb() {
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { orders: [], transactions: [] };
  }
}

function writeLocalDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporaryPath = `${DB_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, DB_PATH);
}

export async function withDb(operation, { write = true } = {}) {
  if (!sql) {
    if (process.env.VERCEL) throw new Error('FAMAPP_DATABASE_URL is required');
    const state = readLocalDb();
    const result = operation(state);
    if (write) writeLocalDb(state);
    return result;
  }

  if (!write) {
    const [row] = await sql`select state from famapp_gateway.store where id = 1`;
    if (!row) throw new Error('Gateway storage has not been initialized');
    return operation(row.state);
  }

  return sql.begin(async (transaction) => {
    const [row] = await transaction`select state from famapp_gateway.store where id = 1 for update`;
    if (!row) throw new Error('Gateway storage has not been initialized');
    const originalState = JSON.stringify(row.state);
    const result = operation(row.state);
    if (JSON.stringify(row.state) !== originalState) {
      await transaction`update famapp_gateway.store set state = ${transaction.json(row.state)} where id = 1`;
    }
    return result;
  });
}

export function expireOldOrders(db, expiryMinutes = 5) {
  const now = Date.now();
  const cutoff = expiryMinutes * 60 * 1000;
  let changed = false;

  for (const order of db.orders) {
    if (order.status === 'PENDING' && now - new Date(order.createdAt).getTime() > cutoff) {
      order.status = 'EXPIRED';
      changed = true;
    }
  }
  return changed;
}

/**
 * Matches an incoming credit amount against the oldest PENDING order first.
 * If none is PENDING, checks recently EXPIRED orders (last 30 mins) so late payments aren't lost.
 */
export function matchOrderForTransaction(db, transaction) {
  const amt = transaction.amount;
  const rawUpper = (transaction.raw || '').toUpperCase();

  // Priority 1: Direct session/orderId match if UPI note (tn) appeared in notification/email
  const idMatch = rawUpper.match(/FAM_[A-F0-9]{8}/);
  if (idMatch) {
    const directOrder = db.orders.find(
      (o) =>
        o.orderId === idMatch[0] &&
        (o.status === 'PENDING' || o.status === 'EXPIRED') &&
        Math.abs(o.amount - amt) < 0.01
    );
    if (directOrder) {
      directOrder.latePayment = directOrder.status === 'EXPIRED';
      directOrder.status = 'PAID';
      directOrder.paidAt = transaction.receivedAt;
      directOrder.transactionId = transaction.txId;
      transaction.matchedOrderId = directOrder.orderId;
      return directOrder;
    }
  }

  // Priority 2: Match oldest PENDING order with exact amount
  const pendingOrder = [...db.orders]
    .reverse()
    .find((o) => o.status === 'PENDING' && Math.abs(o.amount - amt) < 0.01);

  if (pendingOrder) {
    pendingOrder.status = 'PAID';
    pendingOrder.paidAt = transaction.receivedAt;
    pendingOrder.transactionId = transaction.txId;
    pendingOrder.latePayment = false;
    transaction.matchedOrderId = pendingOrder.orderId;
    return pendingOrder;
  }

  const lateCutoff = Date.now() - 30 * 60 * 1000;
  const expiredOrder = db.orders.find(
    (o) =>
      o.status === 'EXPIRED' &&
      Math.abs(o.amount - amt) < 0.01 &&
      new Date(o.createdAt).getTime() >= lateCutoff
  );

  if (expiredOrder) {
    expiredOrder.status = 'PAID';
    expiredOrder.paidAt = transaction.receivedAt;
    expiredOrder.transactionId = transaction.txId;
    expiredOrder.latePayment = true;
    transaction.matchedOrderId = expiredOrder.orderId;
    return expiredOrder;
  }

  return null;
}

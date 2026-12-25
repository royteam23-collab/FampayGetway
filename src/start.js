import 'dotenv/config';
import app from './server.js';
import { startEmailPoller } from './emailPoller.js';

const port = Number(process.env.SERVER_PORT) || Number(process.env.PORT) || 3000;

app.listen(port, '0.0.0.0', () => {
  console.log(`FamApp Gateway running on port ${port}`);
  if (!process.env.VERCEL) {
    startEmailPoller({ expiryMinutes: Number(process.env.ORDER_EXPIRY_MINUTES) || 5 });
  }
});

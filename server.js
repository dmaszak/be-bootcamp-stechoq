import http from 'node:http';
import app from './src/app.js';
import config from './src/config/env.js';
import { connectDatabase } from './src/config/database.js';
import { attachRealtime } from './src/realtime/index.js';
import { startAggregator } from './src/workers/aggregator.js';

try {
  await connectDatabase();
} catch (err) {
  console.error('Gagal tersambung ke basis data:', err.message);
  process.exit(1);
}

// REST (Express) dan Socket.IO berbagi satu server HTTP dan satu port
const server = http.createServer(app);
attachRealtime(server);

// HTTP API, kedua namespace, dan cron OEE di satu proses. Cron hanya boleh
// berjalan di satu instance: OEE_CRON=off mematikannya di instance lain.
if (config.oeeCron) startAggregator();

server.listen(config.port, () => {
  console.log(`Server berjalan di http://localhost:${config.port}`);
  console.log(`Socket.IO: http://localhost:${config.port}/production dan /andon`);
  console.log(`Cron OEE per jam: ${config.oeeCron ? 'setiap 5 menit' : 'mati (OEE_CRON=off)'}`);
  console.log(`Dokumentasi API: http://localhost:${config.port}/api/docs`);
  console.log(`Umur access token: ${config.accessTokenTtl}`);
});

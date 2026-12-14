import { Server } from 'socket.io';
import config from '../config/env.js';
import setupProduction from './production.js';
import setupAndon from './andon.js';
import * as hub from './hub.js';

/**
 * Socket.IO di server HTTP yang sama dengan REST (satu port).
 * Socket tidak memakai cookie (identitas dari access token di handshake),
 * tetapi origin FE tetap harus diizinkan karena peramban memeriksa CORS
 * untuk transport polling.
 *
 *   /production  Operator Playground (P6–P7), realtime/production.js
 *   /andon       layar Andon (P9), realtime/andon.js
 *
 * hub.init(io): layanan dan cron mengirim ke /andon lewat realtime/hub.js.
 */
export function attachRealtime(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigins, credentials: true },
    // Status koneksi Playground diambil dari WebSocket itu sendiri, tanpa
    // event heartbeat terpisah. Bawaan Socket.IO (25 s + 20 s) terlalu lama;
    // dengan nilai ini tablet yang mati terdeteksi dalam sekitar 15 detik.
    pingInterval: 5000,
    pingTimeout: 10000,
  });
  setupProduction(io);
  setupAndon(io);
  hub.init(io);
  return io;
}

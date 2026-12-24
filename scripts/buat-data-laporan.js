// Data produksi tiruan untuk latihan laporan P10 (bagian 1):
// 7 hari terakhir (sampai kemarin), MC-01 dan MC-02, shift Pagi dan Malam.
// Semua shift sudah dikunci, jadi langsung muncul di /api/v1/reports/*.
//
//   npm run data:laporan                       7 hari sampai kemarin
//   npm run data:laporan -- 2026-12-01 14      14 hari mulai 1 Des
//
// WO tiruan bernomor DEMO-…; menjalankan ulang menghapus data DEMO lama
// lebih dulu. Data lain (WO PROD-…) tidak disentuh.
import { sequelize } from '../src/models/index.js';
import { generateReportData } from './lib/dataLaporan.js';

const [fromArg, daysArg] = process.argv.slice(2);
const days = Number(daysArg) || 7;
const yesterday = new Date(Date.now() + 7 * 3_600_000 - 86_400_000); // WIB
const from = fromArg ?? new Date(yesterday.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);

try {
  const started = Date.now();
  const summary = await generateReportData({ from, days });
  console.log(`Data laporan ${from} (+${days} hari): ${summary.sessions} shift, ${summary.cycles} Shoot, `
    + `${summary.downtime} jeda, ${summary.defects} input NG (${((Date.now() - started) / 1000).toFixed(1)} detik)`);
} finally {
  await sequelize.close();
}

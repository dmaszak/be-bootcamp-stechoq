import cron from 'node-cron';
import { ShiftSession } from '../models/index.js';
import * as oeeService from '../services/oee.service.js';
import { publishHourly } from '../services/andon.service.js';

// Cron agregasi OEE (P9): setiap 5 menit, untuk setiap sesi shift yang masih
// berjalan, query per jam (repositories/sql/hourly.sql) dijalankan, hasilnya
// di-upsert ke oee_hourly, lalu dikirim ke layar Andon sebagai `hourly`.
//
// 5 menit dipilih agar baris jam berjalan di tabel KPI tidak tertinggal lama;
// output dan cycle time tetap didorong seketika oleh handler Shoot. Sesi yang
// sudah selesai dikunci di finish shift, jadi tidak disentuh lagi di sini.
//
// Cron hanya boleh berjalan di SATU instance; kalau tidak, hasilnya ditulis
// berulang. Set OEE_CRON=off di instance lain (atau saat menjalankan tes).

export const SCHEDULE = '*/5 * * * *';

/** Satu putaran agregasi; diekspor agar bisa dipanggil tes tanpa menunggu jadwal. */
export async function aggregateOnce() {
  const sessions = await ShiftSession.findAll({ where: { finishedAt: null } });
  for (const session of sessions) {
    try {
      const rows = await oeeService.refreshHourly(session);
      await publishHourly(session.machineId, { rows });
    } catch (err) {
      // Satu sesi gagal tidak menghentikan sesi lain
      console.error('[aggregator] agregasi gagal untuk sesi', session.id, err);
    }
  }
  return sessions.length;
}

export function startAggregator() {
  return cron.schedule(SCHEDULE, aggregateOnce, { name: 'oee-hourly', timezone: 'Asia/Jakarta', noOverlap: true });
}

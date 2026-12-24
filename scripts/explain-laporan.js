// EXPLAIN ANALYZE query laporan utama (P10 bagian 4): jalankan sebelum dan
// sesudah migrasi indeks, bandingkan jenis scan dan waktunya.
//
//   npm run explain:laporan -- 2026-12-14 1      tanggal drill-down, id mesin
//
// Query di sini sama bentuknya dengan repositories/report.repository.js
// (WHERE dari report.where.build). Jalankan di basis data yang datanya cukup
// banyak (npm run data:laporan -- <tanggal> 30), bukan di basis data kosong:
// pada tabel kecil PostgreSQL memang memilih Seq Scan.
import { QueryTypes } from 'sequelize';
import { sequelize } from '../src/models/index.js';
import { build } from '../src/repositories/report.where.js';

const [date = new Date(Date.now() + 7 * 3_600_000 - 86_400_000).toISOString().slice(0, 10), machineId = '1'] = process.argv.slice(2);
const drill = { from: date, to: date, machineIds: [Number(machineId)] };

const QUERIES = {
  'Drill-down Shoot (production_cycles, satu mesin satu tanggal)': () => {
    const { where, replacements } = build(drill, 'c');
    return [`SELECT c.id, c.occurred_at FROM production_cycles c
             JOIN oee_shift o ON o.shift_session_id = c.shift_session_id
             WHERE ${where} ORDER BY c.occurred_at, c.id LIMIT 20`, replacements];
  },
  'Drill-down NG (defect_logs, satu mesin satu tanggal)': () => {
    const { where, replacements } = build(drill, 'd');
    return [`SELECT d.id, d.qty FROM defect_logs d WHERE ${where} AND d.defect_id = 1`, replacements];
  },
  'Drill-down downtime (downtime_logs, satu mesin satu tanggal)': () => {
    const { where, replacements } = build(drill, 'dl');
    return [`SELECT dl.id, dl.duration_sec FROM downtime_logs dl
             WHERE ${where} AND dl.ended_at IS NOT NULL AND dl.type = 'ABNORMALITY'`, replacements];
  },
};

try {
  const [{ rows }] = await sequelize.query('SELECT COUNT(*) AS rows FROM production_cycles', { type: QueryTypes.SELECT });
  console.log(`production_cycles: ${rows} baris; tanggal ${date}, mesin ${machineId}\n`);
  for (const [title, make] of Object.entries(QUERIES)) {
    const [sql, replacements] = make();
    await sequelize.query('ANALYZE');
    const plan = await sequelize.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, { replacements, type: QueryTypes.SELECT });
    console.log(`== ${title}`);
    for (const line of plan) console.log(`   ${line['QUERY PLAN']}`);
    console.log();
  }
} finally {
  await sequelize.close();
}

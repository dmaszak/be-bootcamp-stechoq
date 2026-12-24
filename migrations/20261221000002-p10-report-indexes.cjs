'use strict';

// P10: indeks untuk filter laporan dan drill-down. Diukur dengan
// `npm run explain:laporan` sebelum dan sesudah migrasi ini; hasilnya di
// docs/QA-P10.md (Parallel Seq Scan → Bitmap/Index Scan pada production_cycles).
//
//   idx_cycles_machine_date     drill-down Shoot: satu mesin, satu tanggal produksi
//   idx_defects_machine_date    drill-down NG
//   idx_downtime_machine_date   drill-down downtime
//   idx_downtime_session_time   kejadian satu sesi berurutan (breakdown OEE)
//
// Sudah ada dari pertemuan sebelumnya, tidak dibuat ulang:
//   production_cycles (shift_session_id, occurred_at)   P6, Shoot per sesi berurutan
//   oee_shift (machine_id, production_date)             P9
//
// Urutan kolom: kesamaan (machine_id =) dulu, lalu rentang (production_date
// BETWEEN). Filter tanpa mesin tetap bisa memakai indeks yang sama lewat
// skip scan (PostgreSQL 18+). Di produksi dengan tabel besar, buat indeks
// dengan CREATE INDEX CONCURRENTLY di luar transaksi agar tabel tidak terkunci.

const INDEXES = [
  ['production_cycles', ['machine_id', 'production_date'], 'idx_cycles_machine_date'],
  ['defect_logs', ['machine_id', 'production_date'], 'idx_defects_machine_date'],
  ['downtime_logs', ['machine_id', 'production_date'], 'idx_downtime_machine_date'],
  ['downtime_logs', ['shift_session_id', 'started_at'], 'idx_downtime_session_time'],
];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const [table, fields, name] of INDEXES) await queryInterface.addIndex(table, fields, { name, transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const [table, , name] of INDEXES) await queryInterface.removeIndex(table, name, { transaction });
    });
  },
};

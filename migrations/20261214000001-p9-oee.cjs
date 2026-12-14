'use strict';

// P9: hasil layanan OEE.
//   oee_hourly  satu baris = satu jam satu sesi shift; diperbarui cron 5 menit
//               dan sekali lagi saat finish shift. Unik (shift_session_id, hour_start)
//               agar upsert (bulkCreate updateOnDuplicate) bisa dipakai.
//   oee_shift   KPI final satu sesi, ditulis di transaksi finish shift.
//               locked_at terisi = angka terkunci; hitung ulang ditolak.
//   oee_daily   KPI per mesin per tanggal produksi (WIB), dihitung ulang dari
//               JUMLAH detik dan pcs oee_shift, bukan rata-rata persentase.
//
// Semua durasi dalam detik. Rasio (availability, performance, quality, oee,
// efficiency) disimpan sebagai pecahan 0–1, empat angka di belakang koma;
// insufficient_data = ada pembagi nol, komponennya bernilai 0.

const seconds = (Sequelize) => ({ type: Sequelize.DECIMAL(12, 2), allowNull: false, defaultValue: 0 });
const ratio = (Sequelize) => ({ type: Sequelize.DECIMAL(8, 4), allowNull: false, defaultValue: 0 });
const pcs = (Sequelize) => ({ type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 });

/** Kolom hasil computeOee, sama di ketiga tabel. */
const kpiColumns = (Sequelize) => ({
  available_sec: seconds(Sequelize),
  downtime_sec: seconds(Sequelize),
  operating_sec: seconds(Sequelize),
  availability: ratio(Sequelize),
  performance: ratio(Sequelize),
  quality: ratio(Sequelize),
  oee: ratio(Sequelize),
  efficiency: ratio(Sequelize),
  insufficient_data: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
});

/** Masukan computeOee untuk satu shift atau satu hari. */
const totalColumns = (Sequelize) => ({
  shift_sec: seconds(Sequelize),
  scheduled_break_sec: seconds(Sequelize),
  actual_break_sec: seconds(Sequelize),
  abnormality_sec: seconds(Sequelize),
  setup_sec: seconds(Sequelize),
  planned_ct_sec: { type: Sequelize.DECIMAL(10, 4), allowNull: false, defaultValue: 0 },
  actual: pcs(Sequelize),
  ng: pcs(Sequelize),
  plan_qty: pcs(Sequelize),
});

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const now = { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('now') };
      const machine = { type: Sequelize.INTEGER, allowNull: false, references: { model: 'machines', key: 'id' }, onDelete: 'RESTRICT' };
      const session = { type: Sequelize.INTEGER, allowNull: false, references: { model: 'shift_sessions', key: 'id' }, onDelete: 'CASCADE' };

      await queryInterface.createTable('oee_hourly', {
        id: { type: Sequelize.BIGINT, primaryKey: true, autoIncrement: true },
        machine_id: machine,
        shift_session_id: session,
        hour_start: { type: Sequelize.DATE, allowNull: false },
        // Detik sesi di jam itu (jam pertama dan terakhir bisa kurang dari 3600)
        work_sec: seconds(Sequelize),
        actual: pcs(Sequelize),
        ng: pcs(Sequelize),
        setup_sec: seconds(Sequelize),
        abnormality_sec: seconds(Sequelize),
        break_sec: seconds(Sequelize),
        plan: pcs(Sequelize),
        ...kpiColumns(Sequelize),
        created_at: now,
        updated_at: now,
      }, { transaction });
      await queryInterface.addIndex('oee_hourly', ['shift_session_id', 'hour_start'], { unique: true, transaction });
      await queryInterface.addIndex('oee_hourly', ['machine_id', 'hour_start'], { transaction });

      await queryInterface.createTable('oee_shift', {
        id: { type: Sequelize.BIGINT, primaryKey: true, autoIncrement: true },
        shift_session_id: { ...session, unique: true },
        machine_id: machine,
        // Tanggal mulai shift dalam WIB, walau shift melewati tengah malam
        production_date: { type: Sequelize.DATEONLY, allowNull: false },
        ...totalColumns(Sequelize),
        ...kpiColumns(Sequelize),
        locked_at: { type: Sequelize.DATE, allowNull: false },
        created_at: now,
        updated_at: now,
      }, { transaction });
      await queryInterface.addIndex('oee_shift', ['machine_id', 'production_date'], { transaction });

      await queryInterface.createTable('oee_daily', {
        id: { type: Sequelize.BIGINT, primaryKey: true, autoIncrement: true },
        machine_id: machine,
        production_date: { type: Sequelize.DATEONLY, allowNull: false },
        shift_count: pcs(Sequelize),
        ...totalColumns(Sequelize),
        ...kpiColumns(Sequelize),
        created_at: now,
        updated_at: now,
      }, { transaction });
      await queryInterface.addIndex('oee_daily', ['machine_id', 'production_date'], { unique: true, transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const table of ['oee_daily', 'oee_shift', 'oee_hourly']) await queryInterface.dropTable(table, { transaction });
    });
  },
};

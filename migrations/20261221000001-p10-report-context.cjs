'use strict';

// P10: kolom konteks laporan di setiap tabel fakta.
//
// Filter laporan sama untuk semua halaman: rentang tanggal produksi, shift,
// mesin, dan part. Sebelum P10 konteks itu hanya bisa didapat lewat JOIN
// shift_sessions → work_orders, sehingga setiap query laporan harus JOIN dua
// tabel hanya untuk memfilter, dan indeks (machine_id, production_date) tidak
// bisa dibuat di tabel fakta. Konteks disalin sekali saat baris ditulis:
//
//   shift_sessions    production_date, shift_id, item_id      (dari WO saat start shift)
//   production_cycles machine_id, production_date, shift_id, item_id   (dari sesi)
//   downtime_logs     production_date, shift_id, item_id      (dari sesi)
//   defect_logs       production_date, shift_id, item_id      (dari sesi)
//   oee_shift         shift_id, item_id                       (dari sesi)
//
// production_date = tanggal mulai sesi dalam WIB, sama dengan oee_shift.
// Shift Malam 22.00–06.00 tetap milik tanggal mulainya. shift_id boleh kosong
// (WO manual tanpa shift); production_date dan item_id selalu terisi.
//
// Baris lama diisi dari shift_sessions/work_orders di migrasi ini juga.

const WIB_DATE = "(ss.started_at AT TIME ZONE 'Asia/Jakarta')::date";
const FACTS = ['production_cycles', 'downtime_logs', 'defect_logs'];

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (sql) => queryInterface.sequelize.query(sql, { transaction });
      const date = { type: Sequelize.DATEONLY, allowNull: true };
      const shift = { type: Sequelize.INTEGER, allowNull: true, references: { model: 'shifts', key: 'id' }, onDelete: 'RESTRICT' };
      const item = { type: Sequelize.INTEGER, allowNull: true, references: { model: 'items', key: 'id' }, onDelete: 'RESTRICT' };
      const machine = { type: Sequelize.INTEGER, allowNull: true, references: { model: 'machines', key: 'id' }, onDelete: 'RESTRICT' };

      // 1. shift_sessions dari work_orders
      await queryInterface.addColumn('shift_sessions', 'production_date', date, { transaction });
      await queryInterface.addColumn('shift_sessions', 'shift_id', shift, { transaction });
      await queryInterface.addColumn('shift_sessions', 'item_id', item, { transaction });
      await q(`
        UPDATE shift_sessions ss
           SET production_date = ${WIB_DATE}, shift_id = wo.shift_id, item_id = wo.item_id
          FROM work_orders wo
         WHERE wo.id = ss.work_order_id`);

      // 2. tabel fakta dari shift_sessions
      await queryInterface.addColumn('production_cycles', 'machine_id', machine, { transaction });
      for (const table of FACTS) {
        await queryInterface.addColumn(table, 'production_date', date, { transaction });
        await queryInterface.addColumn(table, 'shift_id', shift, { transaction });
        await queryInterface.addColumn(table, 'item_id', item, { transaction });
        const machineSet = table === 'production_cycles' ? 'machine_id = ss.machine_id,' : '';
        await q(`
          UPDATE ${table} t
             SET ${machineSet} production_date = ss.production_date, shift_id = ss.shift_id, item_id = ss.item_id
            FROM shift_sessions ss
           WHERE ss.id = t.shift_session_id`);
      }

      await queryInterface.addColumn('oee_shift', 'shift_id', shift, { transaction });
      await queryInterface.addColumn('oee_shift', 'item_id', item, { transaction });
      await q(`
        UPDATE oee_shift o
           SET shift_id = ss.shift_id, item_id = ss.item_id
          FROM shift_sessions ss
         WHERE ss.id = o.shift_session_id`);

      // 3. NOT NULL setelah terisi (shift_id tetap boleh kosong)
      const required = { shift_sessions: ['production_date', 'item_id'], oee_shift: ['item_id'] };
      for (const table of FACTS) required[table] = ['production_date', 'item_id'];
      required.production_cycles.push('machine_id');
      for (const [table, columns] of Object.entries(required)) {
        for (const column of columns) await q(`ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL`);
      }
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn('oee_shift', 'item_id', { transaction });
      await queryInterface.removeColumn('oee_shift', 'shift_id', { transaction });
      for (const table of [...FACTS, 'shift_sessions']) {
        for (const column of ['item_id', 'shift_id', 'production_date']) await queryInterface.removeColumn(table, column, { transaction });
      }
      await queryInterface.removeColumn('production_cycles', 'machine_id', { transaction });
    });
  },
};

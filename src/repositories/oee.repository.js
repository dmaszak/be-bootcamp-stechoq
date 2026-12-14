import { readFileSync } from 'node:fs';
import { QueryTypes } from 'sequelize';
import { sequelize, OeeHourly, OeeShift, OeeDaily } from '../models/index.js';

// Query OEE (P9). Agregasi memakai raw SQL (generate_series, pemotongan
// interval, CTE) lewat sequelize.query dengan replacements, tidak pernah
// menyambung string. Query per jam disimpan di sql/hourly.sql agar bisa
// dijalankan langsung di klien PostgreSQL.

const HOURLY_SQL = readFileSync(new URL('./sql/hourly.sql', import.meta.url), 'utf8');

/** PostgreSQL mengembalikan NUMERIC dan COUNT sebagai string. */
const num = (value) => Number(value ?? 0);

/**
 * Satu baris per jam sesi: { hourStart, workSec, actual, ng, setupSec,
 * abnormalitySec, breakSec, plan }. Sesi berjalan dihitung sampai `now`.
 */
export async function hourly(sessionId, { now = new Date(), transaction } = {}) {
  const rows = await sequelize.query(HOURLY_SQL, {
    replacements: { sessionId, now }, type: QueryTypes.SELECT, transaction,
  });
  return rows.map((row) => ({
    hourStart: new Date(row.hour_start),
    workSec: num(row.work_sec),
    actual: num(row.actual),
    ng: num(row.ng),
    setupSec: num(row.setup_sec),
    abnormalitySec: num(row.abnormality_sec),
    breakSec: num(row.break_sec),
    plan: num(row.plan),
  }));
}

const KPI_FIELDS = [
  'availableSec', 'downtimeSec', 'operatingSec', 'availability', 'performance', 'quality', 'oee', 'efficiency', 'insufficientData',
];

/** Upsert baris per jam; butuh indeks unik (shift_session_id, hour_start). */
export function upsertHourly(machineId, shiftSessionId, rows, { transaction } = {}) {
  return OeeHourly.bulkCreate(
    rows.map((row) => ({ machineId, shiftSessionId, ...row })),
    {
      updateOnDuplicate: ['workSec', 'actual', 'ng', 'setupSec', 'abnormalitySec', 'breakSec', 'plan', ...KPI_FIELDS, 'updatedAt'],
      conflictAttributes: ['shiftSessionId', 'hourStart'],
      transaction,
    },
  );
}

const TOTALS_SQL = `
  SELECT (ss.started_at AT TIME ZONE 'Asia/Jakarta')::date AS production_date,
         ss.started_at,
         COALESCE(ss.finished_at, CAST(:now AS timestamptz)) AS ended_at,
         wo.planned_ct_sec,
         wo.plan_qty,
         (SELECT COUNT(*) FROM production_cycles c WHERE c.shift_session_id = ss.id) AS actual,
         (SELECT COALESCE(SUM(qty), 0) FROM defect_logs n WHERE n.shift_session_id = ss.id) AS ng,
         COALESCE(SUM(EXTRACT(EPOCH FROM COALESCE(d.ended_at, ss.finished_at, CAST(:now AS timestamptz)) - d.started_at))
                  FILTER (WHERE d.type = 'BREAK'), 0) AS actual_break_sec,
         COALESCE(SUM(EXTRACT(EPOCH FROM COALESCE(d.ended_at, ss.finished_at, CAST(:now AS timestamptz)) - d.started_at))
                  FILTER (WHERE d.type = 'ABNORMALITY'), 0) AS abnormality_sec,
         COALESCE(SUM(EXTRACT(EPOCH FROM COALESCE(d.ended_at, ss.finished_at, CAST(:now AS timestamptz)) - d.started_at))
                  FILTER (WHERE d.type = 'SETUP'), 0) AS setup_sec
  FROM shift_sessions ss
  JOIN work_orders wo ON wo.id = ss.work_order_id
  LEFT JOIN downtime_logs d ON d.shift_session_id = ss.id
  WHERE ss.id = :sessionId
  GROUP BY ss.id, wo.id`;

/**
 * Jumlah detik dan pcs satu sesi, masukan computeOee. Tanggal produksi =
 * tanggal mulai shift dalam WIB, walau shift melewati tengah malam.
 */
export async function sessionTotals(sessionId, { now = new Date(), transaction } = {}) {
  const [row] = await sequelize.query(TOTALS_SQL, { replacements: { sessionId, now }, type: QueryTypes.SELECT, transaction });
  if (!row) return null;
  return {
    productionDate: row.production_date,
    elapsedSec: Math.max(0, (new Date(row.ended_at) - new Date(row.started_at)) / 1000),
    plannedCtSec: num(row.planned_ct_sec),
    planQty: num(row.plan_qty),
    actual: num(row.actual),
    ng: num(row.ng),
    actualBreakSec: num(row.actual_break_sec),
    abnormalitySec: num(row.abnormality_sec),
    setupSec: num(row.setup_sec),
  };
}

export const findShift = (shiftSessionId, { transaction } = {}) => OeeShift.findOne({ where: { shiftSessionId }, transaction });

export const createShift = (values, { transaction } = {}) => OeeShift.create(values, { transaction });

const DAILY_SQL = `
  SELECT COUNT(*) AS shift_count,
         SUM(shift_sec) AS shift_sec,
         SUM(scheduled_break_sec) AS scheduled_break_sec,
         SUM(actual_break_sec) AS actual_break_sec,
         SUM(abnormality_sec) AS abnormality_sec,
         SUM(setup_sec) AS setup_sec,
         SUM(actual) AS actual,
         SUM(ng) AS ng,
         SUM(plan_qty) AS plan_qty,
         -- CT rencana berbobot actual: CT × actual tetap sama dengan jumlah per shift
         SUM(planned_ct_sec * actual) / NULLIF(SUM(actual), 0) AS planned_ct_sec
  FROM oee_shift
  WHERE machine_id = :machineId AND production_date = :productionDate`;

/** Jumlah detik dan pcs seluruh oee_shift satu mesin di satu tanggal produksi. */
export async function dailyTotals(machineId, productionDate, { transaction } = {}) {
  const [row] = await sequelize.query(DAILY_SQL, { replacements: { machineId, productionDate }, type: QueryTypes.SELECT, transaction });
  return {
    shiftCount: num(row.shift_count),
    shiftSec: num(row.shift_sec),
    scheduledBreakSec: num(row.scheduled_break_sec),
    actualBreakSec: num(row.actual_break_sec),
    abnormalitySec: num(row.abnormality_sec),
    setupSec: num(row.setup_sec),
    actual: num(row.actual),
    ng: num(row.ng),
    planQty: num(row.plan_qty),
    plannedCtSec: num(row.planned_ct_sec),
  };
}

/** Upsert oee_daily; butuh indeks unik (machine_id, production_date). */
export function upsertDaily(values, { transaction } = {}) {
  return OeeDaily.bulkCreate([values], {
    updateOnDuplicate: [
      'shiftCount', 'shiftSec', 'scheduledBreakSec', 'actualBreakSec', 'abnormalitySec', 'setupSec',
      'plannedCtSec', 'actual', 'ng', 'planQty', ...KPI_FIELDS, 'updatedAt',
    ],
    conflictAttributes: ['machineId', 'productionDate'],
    transaction,
  });
}

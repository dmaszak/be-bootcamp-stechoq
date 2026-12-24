import { QueryTypes } from 'sequelize';
import { sequelize } from '../models/index.js';
import { build } from './report.where.js';

// Query laporan (P10). Semua WHERE dari report.where.build(), semua nilai
// lewat replacements. Laporan hanya membaca shift yang SUDAH DIKUNCI
// (JOIN oee_shift): angka final yang sama dengan KPI shift, sehingga total di
// halaman produktivitas, Pareto NG, downtime, dan OEE saling cocok. Gambaran
// shift yang sedang berjalan ada di layar Andon, bukan di laporan.
//
// Fungsi window yang dipakai:
//   SUM() OVER (ORDER BY …)   persentase kumulatif Pareto NG
//   LAG() OVER (PARTITION BY) CT aktual per Shoot di drill-down produktivitas
//
// Drill-down berhalaman: baris satu halaman dan totalnya (meta) diambil
// dengan dua query berfilter sama, dijalankan bersamaan oleh service.

/** PostgreSQL mengembalikan NUMERIC, SUM(bigint), dan COUNT sebagai string. */
const num = (value) => (value === null || value === undefined ? null : Number(value));
const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const page = (pagination) => ({ limit: pagination.limit, offset: pagination.offset });

/** Shift tanpa masterdata (WO manual tanpa shift) diberi label ini. */
export const NO_SHIFT = 'Tanpa shift';

// ---------------------------------------------------------------------------
// Produktivitas
// ---------------------------------------------------------------------------

/** Actual, rencana, dan NG per tanggal (groupBy day) atau per tanggal + shift. */
export async function productivity(filter) {
  const { where, replacements } = build(filter, 'o');
  const byShift = filter.groupBy === 'shift';
  const rows = await select(`
    SELECT o.production_date AS "productionDate",
           ${byShift ? 'o.shift_id' : 'NULL'} AS "shiftId",
           ${byShift ? `COALESCE(MIN(s.name), '${NO_SHIFT}')` : 'NULL'} AS "shiftName",
           SUM(o.actual) AS actual, SUM(o.plan_qty) AS plan, SUM(o.ng) AS ng
    FROM oee_shift o
    LEFT JOIN shifts s ON s.id = o.shift_id
    WHERE ${where}
    GROUP BY o.production_date${byShift ? ', o.shift_id' : ''}
    ORDER BY o.production_date${byShift ? ', MIN(s.start_time) NULLS LAST, o.shift_id' : ''}`, replacements);
  return rows.map((row) => ({ ...row, actual: num(row.actual), plan: num(row.plan), ng: num(row.ng) }));
}

/**
 * Shoot di balik satu batang produktivitas. CT aktual = selisih dengan Shoot
 * sebelumnya di segmen RUNNING yang sama (aturan view v_cycle_ct P7), dihitung
 * di CTE SEBELUM halaman dipotong agar Shoot pertama tiap halaman tetap punya CT.
 * Kolom filter bernilai sama untuk semua Shoot satu sesi, jadi filter tidak
 * memotong partisi LAG.
 */
export async function cycles(filter, pagination) {
  const { where, replacements } = build(filter, 'c');
  const rows = await select(`
    WITH c AS (
      SELECT c.id, c.occurred_at, c.production_date, c.machine_id, c.shift_id, c.shift_session_id,
             EXTRACT(EPOCH FROM c.occurred_at - LAG(c.occurred_at) OVER (
               PARTITION BY c.shift_session_id, c.state_log_id ORDER BY c.occurred_at, c.id)) AS ct_actual_sec
      FROM production_cycles c
      JOIN oee_shift o ON o.shift_session_id = c.shift_session_id
      WHERE ${where}
    )
    SELECT c.id, c.occurred_at AS "occurredAt", c.production_date AS "productionDate",
           c.machine_id AS "machineId", m.code AS "machineCode",
           COALESCE(s.name, '${NO_SHIFT}') AS "shiftName", wo.number AS "workOrderNumber",
           u.name AS "operatorName", ROUND(c.ct_actual_sec, 2) AS "ctActualSec"
    FROM c
    JOIN machines m ON m.id = c.machine_id
    JOIN shift_sessions ss ON ss.id = c.shift_session_id
    JOIN work_orders wo ON wo.id = ss.work_order_id
    LEFT JOIN shifts s ON s.id = c.shift_id
    LEFT JOIN users u ON u.id = ss.operator_id
    ORDER BY c.occurred_at, c.id
    LIMIT :limit OFFSET :offset`, { ...replacements, ...page(pagination) });
  return rows.map((row) => ({ ...row, id: num(row.id), ctActualSec: num(row.ctActualSec) }));
}

/** Jumlah Shoot (dihitung dari production_cycles) dan NG shift-shift itu, untuk meta. */
export async function cycleTotals(filter) {
  const cycle = build(filter, 'c');
  const shift = build(filter, 'o');
  const [row] = await select(`
    SELECT (SELECT COUNT(*) FROM production_cycles c
              JOIN oee_shift o ON o.shift_session_id = c.shift_session_id
             WHERE ${cycle.where}) AS total,
           (SELECT COALESCE(SUM(o.ng), 0) FROM oee_shift o WHERE ${shift.where}) AS ng`, { ...cycle.replacements, ...shift.replacements });
  return { total: num(row.total), ngQty: num(row.ng) };
}

// ---------------------------------------------------------------------------
// NG (Pareto)
// ---------------------------------------------------------------------------

/**
 * Pareto NG: qty per jenis defect, urut terbesar, persentase kumulatif 0–100
 * satu desimal. Baris terakhir selalu 100.0 karena pembilang dan penyebut
 * menjumlah baris yang sama.
 */
export async function defectPareto(filter) {
  const { where, replacements } = build(filter, 'd');
  const rows = await select(`
    WITH per_defect AS (
      SELECT d.defect_id, SUM(d.qty) AS qty
      FROM defect_logs d
      JOIN oee_shift o ON o.shift_session_id = d.shift_session_id
      WHERE ${where}
      GROUP BY d.defect_id
    )
    SELECT p.defect_id AS "defectId", df.code, df.name, p.qty,
           ROUND(100.0 * SUM(p.qty) OVER (ORDER BY p.qty DESC, df.code ROWS UNBOUNDED PRECEDING)
                 / SUM(p.qty) OVER (), 1) AS "cumulativePct"
    FROM per_defect p
    JOIN defects df ON df.id = p.defect_id
    ORDER BY p.qty DESC, df.code`, replacements);
  return rows.map((row) => ({ ...row, qty: num(row.qty), cumulativePct: num(row.cumulativePct) }));
}

/** Input NG di balik satu batang Pareto. */
export async function defectLogs(filter, defectId, pagination) {
  const { where, replacements } = build(filter, 'd');
  const rows = await select(`
    SELECT d.id, d.occurred_at AS "occurredAt", d.production_date AS "productionDate",
           m.code AS "machineCode", wo.number AS "workOrderNumber",
           COALESCE(reporter.name, operator.name) AS "operatorName", d.qty, d.note
    FROM defect_logs d
    JOIN oee_shift o ON o.shift_session_id = d.shift_session_id
    JOIN machines m ON m.id = d.machine_id
    JOIN shift_sessions ss ON ss.id = d.shift_session_id
    JOIN work_orders wo ON wo.id = ss.work_order_id
    LEFT JOIN users reporter ON reporter.id = d.reported_by
    LEFT JOIN users operator ON operator.id = ss.operator_id
    WHERE ${where} AND d.defect_id = :defectId
    ORDER BY d.occurred_at, d.id
    LIMIT :limit OFFSET :offset`, { ...replacements, defectId, ...page(pagination) });
  return rows.map((row) => ({ ...row, id: num(row.id) }));
}

/** Jumlah baris dan qty satu jenis defect, untuk meta. */
export async function defectTotals(filter, defectId) {
  const { where, replacements } = build(filter, 'd');
  const [row] = await select(`
    SELECT COUNT(*) AS total, COALESCE(SUM(d.qty), 0) AS total_qty
    FROM defect_logs d
    JOIN oee_shift o ON o.shift_session_id = d.shift_session_id
    WHERE ${where} AND d.defect_id = :defectId`, { ...replacements, defectId });
  return { total: num(row.total), totalQty: num(row.total_qty) };
}

// ---------------------------------------------------------------------------
// Downtime
// ---------------------------------------------------------------------------

/** Menit per tanggal per jenis jeda, dua desimal; hanya jeda yang sudah selesai. */
export async function downtimeByDate(filter) {
  const { where, replacements } = build(filter, 'dl');
  const rows = await select(`
    SELECT dl.production_date AS "productionDate",
           ROUND(COALESCE(SUM(dl.duration_sec) FILTER (WHERE dl.type = 'ABNORMALITY'), 0) / 60.0, 2) AS "unplannedMin",
           ROUND(COALESCE(SUM(dl.duration_sec) FILTER (WHERE dl.type = 'SETUP'), 0) / 60.0, 2) AS "plannedMin",
           ROUND(COALESCE(SUM(dl.duration_sec) FILTER (WHERE dl.type = 'BREAK'), 0) / 60.0, 2) AS "breakMin"
    FROM downtime_logs dl
    JOIN oee_shift o ON o.shift_session_id = dl.shift_session_id
    WHERE ${where} AND dl.ended_at IS NOT NULL
    GROUP BY dl.production_date
    ORDER BY dl.production_date`, replacements);
  return rows.map((row) => ({
    productionDate: row.productionDate,
    unplannedMin: num(row.unplannedMin),
    plannedMin: num(row.plannedMin),
    breakMin: num(row.breakMin),
  }));
}

/** Total detik per jenis untuk kartu ringkasan (dijumlah dulu, baru dibulatkan). */
export async function downtimeTotals(filter) {
  const { where, replacements } = build(filter, 'dl');
  const rows = await select(`
    SELECT dl.type, SUM(dl.duration_sec) AS sec
    FROM downtime_logs dl
    JOIN oee_shift o ON o.shift_session_id = dl.shift_session_id
    WHERE ${where} AND dl.ended_at IS NOT NULL
    GROUP BY dl.type`, replacements);
  return Object.fromEntries(rows.map((row) => [row.type, num(row.sec)]));
}

/**
 * Jeda di balik satu segmen batang downtime. Target hanya untuk dandori
 * (waktu standar masterdata); abnormality dan break tidak punya target per kejadian.
 */
export async function downtimeEvents(filter, type, pagination) {
  const { where, replacements } = build(filter, 'dl');
  const rows = await select(`
    SELECT dl.id, dl.type, dl.production_date AS "productionDate",
           dl.started_at AS "startedAt", dl.ended_at AS "endedAt", dl.duration_sec AS "durationSec",
           m.code AS "machineCode", wo.number AS "workOrderNumber",
           COALESCE(a.code, ps.code) AS "reasonCode",
           COALESCE(a.name, ps.name, 'Break') AS "reasonName",
           ps.standard_minutes * 60 AS "targetSec",
           -- GREATEST mengabaikan NULL, jadi jeda tanpa target harus dijaga sendiri
           CASE WHEN ps.id IS NOT NULL THEN GREATEST(dl.duration_sec - ps.standard_minutes * 60, 0) END AS "overTargetSec"
    FROM downtime_logs dl
    JOIN oee_shift o ON o.shift_session_id = dl.shift_session_id
    JOIN machines m ON m.id = dl.machine_id
    JOIN shift_sessions ss ON ss.id = dl.shift_session_id
    JOIN work_orders wo ON wo.id = ss.work_order_id
    LEFT JOIN abnormalities a ON a.id = dl.abnormality_id
    LEFT JOIN production_setups ps ON ps.id = dl.production_setup_id
    WHERE ${where} AND dl.ended_at IS NOT NULL AND dl.type = :type
    ORDER BY dl.started_at, dl.id
    LIMIT :limit OFFSET :offset`, { ...replacements, type, ...page(pagination) });
  return rows.map((row) => ({
    ...row,
    id: num(row.id),
    durationSec: num(row.durationSec),
    targetSec: num(row.targetSec),
    overTargetSec: num(row.overTargetSec),
  }));
}

/** Jumlah jeda dan detiknya untuk satu jenis, untuk meta (totalMin = segmen batang). */
export async function downtimeEventTotals(filter, type) {
  const { where, replacements } = build(filter, 'dl');
  const [row] = await select(`
    SELECT COUNT(*) AS total, COALESCE(SUM(dl.duration_sec), 0) AS total_sec
    FROM downtime_logs dl
    JOIN oee_shift o ON o.shift_session_id = dl.shift_session_id
    WHERE ${where} AND dl.ended_at IS NOT NULL AND dl.type = :type`, { ...replacements, type });
  return { total: num(row.total), totalSec: num(row.total_sec) };
}

// ---------------------------------------------------------------------------
// OEE
// ---------------------------------------------------------------------------

/**
 * Jumlah komponen oee_shift per kelompok (tanpa kelompok, per tanggal, atau
 * per mesin). KPI dihitung ulang dari jumlah ini dengan computeOee, bukan
 * rata-rata persentase, sama seperti oee_daily (P9).
 */
export async function oeeTotals(filter, groupBy = null) {
  const { where, replacements } = build(filter, 'o');
  const groups = {
    date: { select: 'o.production_date AS "productionDate",', group: 'GROUP BY o.production_date', order: 'ORDER BY o.production_date' },
    machine: {
      select: 'o.machine_id AS "machineId", MIN(m.code) AS "machineCode", MIN(m.name) AS "machineName",',
      group: 'GROUP BY o.machine_id',
      order: 'ORDER BY MIN(m.code)',
    },
  }[groupBy] ?? { select: '', group: '', order: '' };
  const rows = await select(`
    SELECT ${groups.select}
           COUNT(*) AS shift_count,
           COALESCE(SUM(o.shift_sec), 0) AS shift_sec,
           COALESCE(SUM(o.scheduled_break_sec), 0) AS scheduled_break_sec,
           COALESCE(SUM(o.actual_break_sec), 0) AS actual_break_sec,
           COALESCE(SUM(o.abnormality_sec), 0) AS abnormality_sec,
           COALESCE(SUM(o.setup_sec), 0) AS setup_sec,
           COALESCE(SUM(o.actual), 0) AS actual,
           COALESCE(SUM(o.ng), 0) AS ng,
           COALESCE(SUM(o.plan_qty), 0) AS plan_qty,
           -- CT rencana berbobot actual, sama dengan oee_daily
           SUM(o.planned_ct_sec * o.actual) / NULLIF(SUM(o.actual), 0) AS planned_ct_sec
    FROM oee_shift o
    JOIN machines m ON m.id = o.machine_id
    WHERE ${where}
    ${groups.group}
    ${groups.order}`, replacements);
  return rows.map((row) => ({
    ...(row.productionDate !== undefined && { productionDate: row.productionDate }),
    ...(row.machineId !== undefined && { machineId: row.machineId, machineCode: row.machineCode, machineName: row.machineName }),
    shiftCount: num(row.shift_count),
    shiftSec: num(row.shift_sec),
    scheduledBreakSec: num(row.scheduled_break_sec),
    actualBreakSec: num(row.actual_break_sec),
    abnormalitySec: num(row.abnormality_sec),
    setupSec: num(row.setup_sec),
    actual: num(row.actual),
    ng: num(row.ng),
    planQty: num(row.plan_qty),
    plannedCtSec: num(row.planned_ct_sec) ?? 0,
  }));
}

/** Shift terkunci di balik satu titik tren OEE atau satu batang mesin. */
export async function oeeSessions(filter, pagination) {
  const { where, replacements } = build(filter, 'o');
  const rows = await select(`
    SELECT o.shift_session_id AS "sessionId", o.production_date AS "productionDate",
           o.machine_id AS "machineId", m.code AS "machineCode",
           COALESCE(s.name, '${NO_SHIFT}') AS "shiftName", wo.number AS "workOrderNumber", i.part_number AS "partNumber",
           o.actual, o.ng, o.oee, o.availability, o.performance, o.quality, o.locked_at AS "lockedAt"
    FROM oee_shift o
    JOIN machines m ON m.id = o.machine_id
    JOIN shift_sessions ss ON ss.id = o.shift_session_id
    JOIN work_orders wo ON wo.id = ss.work_order_id
    JOIN items i ON i.id = o.item_id
    LEFT JOIN shifts s ON s.id = o.shift_id
    WHERE ${where}
    ORDER BY o.production_date, ss.started_at, m.code
    LIMIT :limit OFFSET :offset`, { ...replacements, ...page(pagination) });
  return rows.map((row) => ({
    ...row,
    oee: num(row.oee),
    availability: num(row.availability),
    performance: num(row.performance),
    quality: num(row.quality),
  }));
}

export async function countSessions(filter) {
  const { where, replacements } = build(filter, 'o');
  const [row] = await select(`SELECT COUNT(*) AS total FROM oee_shift o WHERE ${where}`, replacements);
  return num(row.total);
}

/** Satu shift terkunci + konteks untuk breakdown; null bila belum dikunci. */
export async function lockedShift(sessionId) {
  const [row] = await select(`
    SELECT o.*, m.code AS machine_code, COALESCE(s.name, '${NO_SHIFT}') AS shift_name, wo.number AS work_order_number,
           ss.finished_at
    FROM oee_shift o
    JOIN machines m ON m.id = o.machine_id
    JOIN shift_sessions ss ON ss.id = o.shift_session_id
    JOIN work_orders wo ON wo.id = ss.work_order_id
    LEFT JOIN shifts s ON s.id = o.shift_id
    WHERE o.shift_session_id = :sessionId`, { sessionId });
  return row ?? null;
}

/** Kejadian mentah satu sesi: jeda dan NG, untuk ditampilkan di breakdown. */
export async function sessionEvents(sessionId) {
  const [downtime, defects] = await Promise.all([
    select(`
      SELECT dl.id, dl.type, dl.started_at AS "startedAt", dl.ended_at AS "endedAt", dl.duration_sec AS "durationSec",
             COALESCE(a.name, ps.name, 'Break') AS "reasonName"
      FROM downtime_logs dl
      LEFT JOIN abnormalities a ON a.id = dl.abnormality_id
      LEFT JOIN production_setups ps ON ps.id = dl.production_setup_id
      WHERE dl.shift_session_id = :sessionId
      ORDER BY dl.started_at, dl.id`, { sessionId }),
    select(`
      SELECT d.id, d.occurred_at AS "occurredAt", d.qty, df.code AS "defectCode", df.name AS "defectName", d.note
      FROM defect_logs d
      JOIN defects df ON df.id = d.defect_id
      WHERE d.shift_session_id = :sessionId
      ORDER BY d.occurred_at, d.id`, { sessionId }),
  ]);
  return {
    downtime: downtime.map((row) => ({ ...row, id: num(row.id), durationSec: num(row.durationSec) })),
    defects: defects.map((row) => ({ ...row, id: num(row.id) })),
  };
}

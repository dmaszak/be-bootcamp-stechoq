import { z } from 'zod';
import * as reportRepo from '../repositories/report.repository.js';
import { narrow, previousPeriod } from '../repositories/report.where.js';
import { computeOee, round4 } from './oee.calc.js';
import * as oeeRepo from '../repositories/oee.repository.js';
import { isCalendarDate } from '../validators/index.js';
import { DOWNTIME_TYPES } from '../constants.js';
import config from '../config/env.js';
import { AppError, parsePagination, zodDetails } from '../utils/helpers.js';

// Laporan dan drill-down (P10). Filter sudah divalidasi middleware
// reportFilter (req.reportFilter); service menerima filter itu apa adanya.
//
// Aturan angka:
//   - Rasio dikirim sebagai pecahan 0–1, empat desimal. FE memformat sekali.
//     Pengecualian: cumulativePct Pareto dalam persen 0–100 (kontrak FE).
//   - KPI periode/tanggal/mesin dihitung ulang dari JUMLAH komponen oee_shift
//     dengan computeOee (rumus satu tempat, P9), bukan rata-rata persentase.
//   - Drill-down memakai filter yang sama + date/shiftId/machineId batang yang
//     diklik, sehingga total di meta drill-down sama dengan angka batangnya.

const ratio = (a, b) => (b > 0 ? round4(a / b) : 0);
const minutes = (sec) => Math.round((sec / 60) * 100) / 100;

/** Komponen KPI dari hasil computeOee untuk respons. */
const kpi = (result) => ({
  oee: round4(result.oee),
  availability: round4(result.availability),
  performance: round4(result.performance),
  quality: round4(result.quality),
});

const positiveId = (label) => z.coerce.number({ error: `${label} harus angka` }).int(`${label} harus angka`).positive(`${label} harus angka`);

/** Parameter drill-down tambahan; salah → 400 INVALID_FILTER seperti filter utama. */
const drillSchema = z.object({
  date: z.string().refine(isCalendarDate, 'date harus tanggal YYYY-MM-DD yang valid').optional(),
  shiftId: positiveId('shiftId').optional(),
  machineId: positiveId('machineId').optional(),
});

function parseDrill(query, extra = {}) {
  const schema = drillSchema.extend(extra);
  const keys = ['date', 'shiftId', 'machineId', ...Object.keys(extra)];
  const picked = Object.fromEntries(keys.filter((key) => query[key] !== undefined && query[key] !== '').map((key) => [key, query[key]]));
  const result = schema.safeParse(picked);
  if (!result.success) throw new AppError(400, 'INVALID_FILTER', 'Filter drill-down tidak valid', zodDetails(result.error));
  return result.data;
}

const pageMeta = (pagination, extra) => ({ page: pagination.page, limit: pagination.limit, ...extra });

// ---------------------------------------------------------------------------
// Produktivitas
// ---------------------------------------------------------------------------

export async function productivity(filter) {
  const rows = await reportRepo.productivity(filter);
  const series = rows.map((row) => ({
    period: filter.groupBy === 'shift' ? `${row.productionDate} · ${row.shiftName}` : row.productionDate,
    productionDate: row.productionDate,
    shiftId: row.shiftId,
    shiftName: row.shiftName,
    actual: row.actual,
    plan: row.plan,
    ng: row.ng,
    okRatio: ratio(row.actual - row.ng, row.actual),
  }));
  const sum = (key) => series.reduce((total, row) => total + row[key], 0);
  const totalActual = sum('actual');
  const totalPlan = sum('plan');
  const totalNg = sum('ng');
  return {
    summary: {
      totalActual, totalPlan, totalNg,
      achievement: ratio(totalActual, totalPlan),
      okRatio: ratio(totalActual - totalNg, totalActual),
    },
    series,
  };
}

export async function productivityCycles(filter, query) {
  const drill = narrow(filter, parseDrill(query));
  const pagination = parsePagination(query);
  const [rows, totals] = await Promise.all([reportRepo.cycles(drill, pagination), reportRepo.cycleTotals(drill)]);
  return { rows, meta: pageMeta(pagination, totals) };
}

// ---------------------------------------------------------------------------
// NG
// ---------------------------------------------------------------------------

export async function defects(filter) {
  const series = await reportRepo.defectPareto(filter);
  return {
    summary: { totalNg: series.reduce((total, row) => total + row.qty, 0), defectTypes: series.length },
    series,
  };
}

export async function defectLogs(filter, defectIdParam, query) {
  const { defectId, ...drill } = parseDrill({ ...query, defectId: defectIdParam }, { defectId: positiveId('defectId') });
  const narrowed = narrow(filter, drill);
  const pagination = parsePagination(query);
  const [rows, totals] = await Promise.all([
    reportRepo.defectLogs(narrowed, defectId, pagination),
    reportRepo.defectTotals(narrowed, defectId),
  ]);
  return { rows, meta: pageMeta(pagination, totals) };
}

// ---------------------------------------------------------------------------
// Downtime
// ---------------------------------------------------------------------------

export async function downtime(filter) {
  const [series, totals] = await Promise.all([reportRepo.downtimeByDate(filter), reportRepo.downtimeTotals(filter)]);
  const unplannedSec = totals.ABNORMALITY ?? 0;
  const plannedSec = totals.SETUP ?? 0;
  return {
    summary: {
      unplannedMin: minutes(unplannedSec),
      plannedMin: minutes(plannedSec),
      breakMin: minutes(totals.BREAK ?? 0),
      // Break bukan downtime: dipisah di batang sendiri, tidak ikut dijumlah
      downtimeMin: minutes(unplannedSec + plannedSec),
    },
    series,
  };
}

export async function downtimeEvents(filter, query) {
  const { type, ...drill } = parseDrill(query, {
    type: z.enum(DOWNTIME_TYPES, { error: `type wajib salah satu dari: ${DOWNTIME_TYPES.join(', ')}` }),
  });
  const narrowed = narrow(filter, drill);
  const pagination = parsePagination(query);
  const [rows, totals] = await Promise.all([
    reportRepo.downtimeEvents(narrowed, type, pagination),
    reportRepo.downtimeEventTotals(narrowed, type),
  ]);
  return { rows, meta: pageMeta(pagination, { ...totals, totalMin: minutes(totals.totalSec) }) };
}

// ---------------------------------------------------------------------------
// OEE
// ---------------------------------------------------------------------------

const delta = (current, previous) => (previous === null ? null : round4(current - previous));

export async function oee(filter) {
  const previous = previousPeriod(filter);
  const [[current], [before], byDate, byMachine] = await Promise.all([
    reportRepo.oeeTotals(filter),
    reportRepo.oeeTotals(previous),
    reportRepo.oeeTotals(filter, 'date'),
    reportRepo.oeeTotals(filter, 'machine'),
  ]);

  const now = computeOee(current);
  // Periode sebelumnya tanpa shift terkunci: tidak ada pembanding, delta null
  const prev = before.shiftCount > 0 ? kpi(computeOee(before)) : null;
  const shown = kpi(now);

  let last = null;
  const series = byDate.map((row) => {
    const value = kpi(computeOee(row));
    const point = { productionDate: row.productionDate, ...value, deltaOee: last === null ? null : round4(value.oee - last) };
    last = value.oee;
    return point;
  });

  // Peringkat 1 = OEE terendah: mesin yang paling perlu perhatian di atas.
  // Nilai sama = peringkat sama, seperti RANK() di SQL
  const machines = byMachine
    .map((row) => ({ machineId: row.machineId, machineCode: row.machineCode, machineName: row.machineName, ...kpi(computeOee(row)) }))
    .sort((a, b) => a.oee - b.oee || a.machineCode.localeCompare(b.machineCode));
  for (const machine of machines) machine.rank = 1 + machines.filter((other) => other.oee < machine.oee).length;

  return {
    summary: {
      ...shown,
      oeeDelta: delta(shown.oee, prev?.oee ?? null),
      availabilityDelta: delta(shown.availability, prev?.availability ?? null),
      performanceDelta: delta(shown.performance, prev?.performance ?? null),
      qualityDelta: delta(shown.quality, prev?.quality ?? null),
      target: config.oeeTarget,
      insufficientData: current.shiftCount === 0 || now.insufficientData,
      shiftCount: current.shiftCount,
      previous: { from: previous.from, to: previous.to },
    },
    series,
    machines,
  };
}

export async function oeeSessions(filter, query) {
  const drill = narrow(filter, parseDrill(query));
  const pagination = parsePagination(query);
  const [rows, total] = await Promise.all([reportRepo.oeeSessions(drill, pagination), reportRepo.countSessions(drill)]);
  return { rows, meta: pageMeta(pagination, { total }) };
}

/** Selisih di bawah setengah digit terakhir (4 desimal) = sama. */
const CONSISTENT_EPSILON = 0.0005;

/**
 * Breakdown satu shift terkunci: angka tersimpan vs dihitung ulang dari
 * kejadian mentah (Shoot, jeda, NG) dengan rumus yang sama. consistent=false
 * berarti ada data yang berubah setelah shift dikunci; FE wajib menampilkannya.
 */
export async function oeeBreakdown(sessionIdParam) {
  const { sessionId } = parseDrill({ sessionId: sessionIdParam }, { sessionId: positiveId('sessionId') });
  const row = await reportRepo.lockedShift(sessionId);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'KPI shift belum dikunci atau sesi tidak ditemukan');

  const n = Number;
  const stored = {
    availability: n(row.availability), performance: n(row.performance), quality: n(row.quality), oee: n(row.oee),
  };
  // Jadwal (durasi shift, break terjadwal) dan CT rencana dari baris terkunci;
  // sisanya dihitung ulang dari log sampai finished_at
  const raw = await oeeRepo.sessionTotals(sessionId, { now: row.finished_at });
  const recomputed = kpi(computeOee({
    ...raw,
    shiftSec: n(row.shift_sec),
    scheduledBreakSec: n(row.scheduled_break_sec),
  }));
  const consistent = Object.keys(stored).every((key) => Math.abs(stored[key] - recomputed[key]) < CONSISTENT_EPSILON);

  return {
    sessionId,
    productionDate: row.production_date,
    machineCode: row.machine_code,
    shiftName: row.shift_name,
    workOrderNumber: row.work_order_number,
    stored,
    recomputed,
    consistent,
    components: {
      shiftSec: n(row.shift_sec),
      scheduledBreakSec: n(row.scheduled_break_sec),
      actualBreakSec: n(row.actual_break_sec),
      abnormalitySec: n(row.abnormality_sec),
      setupSec: n(row.setup_sec),
      plannedCtSec: n(row.planned_ct_sec),
      actual: n(row.actual),
      ng: n(row.ng),
      planQty: n(row.plan_qty),
      availableSec: n(row.available_sec),
      downtimeSec: n(row.downtime_sec),
      operatingSec: n(row.operating_sec),
    },
    events: await reportRepo.sessionEvents(sessionId),
  };
}

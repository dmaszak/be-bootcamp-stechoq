import { WorkOrder, Shift } from '../models/index.js';
import * as oeeRepo from '../repositories/oee.repository.js';
import { computeOee, hourlyOee, round4 } from './oee.calc.js';
import { durationMinutes } from './shiftTime.js';
import { AppError } from '../utils/helpers.js';

// Layanan OEE (P9). Aturan emas: Andon dan Analytics tidak menghitung ulang
// KPI di klien; semua angka berasal dari sini (rumus di oee.calc.js).
//
//   hourlyRows     tabel KPI per jam, dihitung langsung (keadaan penuh Andon)
//   refreshHourly  sama, lalu disimpan ke oee_hourly (cron 5 menit, workers/aggregator.js)
//   lockShift      KPI final di transaksi finish shift → oee_shift (locked_at) + oee_daily
//   shiftDowntimeSec  total downtime sesi untuk panel 4.8
//
// Shift berjalan vs shift selesai: untuk shift berjalan, durasi shift = waktu
// yang sudah lewat sejak start shift; saat finish shift, durasi shift dari
// masterdata.

const SECONDS_PER_MINUTE = 60;
const sec2 = (value) => Math.round(value * 100) / 100;

const locked = () => new AppError(409, 'OEE_LOCKED', 'KPI sesi shift ini sudah dikunci saat finish shift');

/** Hasil computeOee dibulatkan untuk disimpan dan dikirim. */
function rounded(kpi) {
  return {
    availableSec: sec2(kpi.availableSec),
    downtimeSec: sec2(kpi.downtimeSec),
    operatingSec: sec2(kpi.operatingSec),
    availability: round4(kpi.availability),
    performance: round4(kpi.performance),
    quality: round4(kpi.quality),
    oee: round4(kpi.oee),
    efficiency: round4(kpi.efficiency),
    insufficientData: kpi.insufficientData,
  };
}

async function plannedCtSec(session, transaction) {
  const workOrder = await WorkOrder.findByPk(session.workOrderId, { attributes: ['plannedCtSec'], transaction });
  return Number(workOrder.plannedCtSec);
}

// Query di dalam transaksi berjalan berurutan: satu transaksi = satu koneksi,
// dan pg tidak menerima dua query bersamaan di koneksi yang sama.

/** Baris query per jam + KPI jam itu, dalam bentuk kolom oee_hourly. */
async function computeHourly(session, { now, transaction }) {
  const rows = await oeeRepo.hourly(session.id, { now, transaction });
  const ctSec = await plannedCtSec(session, transaction);
  return rows.map((row) => ({ ...row, ...rounded(hourlyOee(row, ctSec)) }));
}

/**
 * Bentuk baris tabel KPI per jam untuk layar Andon. Nama kolom mengikuti
 * kontrak FE (planQty, actualQty, ngQty); di oee_hourly: plan, actual, ng.
 */
export const presentHourly = (row) => ({
  hourStart: row.hourStart.toISOString(),
  planQty: row.plan,
  actualQty: row.actual,
  ngQty: row.ng,
  setupSec: Math.round(row.setupSec),
  abnormalitySec: Math.round(row.abnormalitySec),
  oee: row.oee,
  availability: row.availability,
  performance: row.performance,
  quality: row.quality,
  insufficientData: row.insufficientData,
});

/** Tabel KPI per jam sesi, dihitung saat ini tanpa disimpan. */
export async function hourlyRows(session, { now = new Date(), transaction } = {}) {
  return (await computeHourly(session, { now, transaction })).map(presentHourly);
}

/**
 * Hitung ulang dan simpan oee_hourly satu sesi. Ditolak (409 OEE_LOCKED)
 * bila KPI sesi sudah dikunci saat finish shift.
 */
export async function refreshHourly(session, { now = new Date(), transaction } = {}) {
  if (await oeeRepo.findShift(session.id, { transaction })) throw locked();
  const rows = await computeHourly(session, { now, transaction });
  await oeeRepo.upsertHourly(session.machineId, session.id, rows, { transaction });
  return rows.map(presentHourly);
}

/** Durasi shift dan break terjadwal dari masterdata, dalam detik; null bila WO tanpa shift. */
async function scheduleOf(session, transaction) {
  const workOrder = await WorkOrder.findByPk(session.workOrderId, {
    attributes: ['id'], include: [{ model: Shift, as: 'shift', attributes: ['startTime', 'endTime', 'breakMinutes'] }], transaction,
  });
  const { shift } = workOrder;
  if (!shift) return null;
  return {
    shiftSec: durationMinutes(shift.startTime, shift.endTime) * SECONDS_PER_MINUTE,
    scheduledBreakSec: shift.breakMinutes * SECONDS_PER_MINUTE,
  };
}

/**
 * Total downtime sesi (panel 4.8): abnormality + dandori + kelebihan break di
 * atas jadwal shift. Jeda yang masih berjalan dihitung sampai `now`.
 */
export async function shiftDowntimeSec(session, { now = new Date(), transaction } = {}) {
  const totals = await oeeRepo.sessionTotals(session.id, { now, transaction });
  const schedule = await scheduleOf(session, transaction);
  const { downtimeSec } = computeOee({
    ...totals,
    shiftSec: totals.elapsedSec,
    // WO tanpa shift: tidak ada jadwal break, break yang terjadi dianggap terjadwal
    scheduledBreakSec: schedule?.scheduledBreakSec ?? totals.actualBreakSec,
  });
  return Math.round(downtimeSec);
}

/**
 * Kunci KPI sesi. Dipanggil DI DALAM transaksi finish shift (dan batal WO
 * yang sedang berjalan), setelah finished_at diisi dan log ditutup:
 *   1. oee_hourly diperbarui terakhir kali
 *   2. oee_shift ditulis dengan locked_at; durasi shift dari masterdata
 *   3. oee_daily tanggal produksi itu dihitung ulang
 */
export async function lockShift(session, { transaction }) {
  if (await oeeRepo.findShift(session.id, { transaction })) throw locked();
  const now = session.finishedAt ?? new Date();
  await refreshHourly(session, { now, transaction });

  const { productionDate, elapsedSec, ...totals } = await oeeRepo.sessionTotals(session.id, { now, transaction });
  const schedule = await scheduleOf(session, transaction);
  // WO tanpa shift (dibuat manual tanpa shift): durasi sesi, break dianggap terjadwal
  const shiftSec = schedule?.shiftSec ?? elapsedSec;
  const scheduledBreakSec = schedule?.scheduledBreakSec ?? totals.actualBreakSec;
  const result = computeOee({ ...totals, shiftSec, scheduledBreakSec });

  const row = await oeeRepo.createShift({
    shiftSessionId: session.id,
    machineId: session.machineId,
    productionDate,
    shiftId: session.shiftId,
    itemId: session.itemId,
    shiftSec: sec2(shiftSec),
    scheduledBreakSec: sec2(scheduledBreakSec),
    actualBreakSec: sec2(totals.actualBreakSec),
    abnormalitySec: sec2(totals.abnormalitySec),
    setupSec: sec2(totals.setupSec),
    plannedCtSec: totals.plannedCtSec,
    actual: totals.actual,
    ng: totals.ng,
    planQty: totals.planQty,
    ...rounded(result),
    lockedAt: new Date(),
  }, { transaction });
  await refreshDaily(session.machineId, productionDate, { transaction });
  return row;
}

/**
 * OEE harian dari KOMPONEN, bukan rata-rata persentase: jumlah detik dan pcs
 * seluruh oee_shift di tanggal produksi itu dimasukkan ke computeOee yang sama.
 */
export async function refreshDaily(machineId, productionDate, { transaction } = {}) {
  const totals = await oeeRepo.dailyTotals(machineId, productionDate, { transaction });
  await oeeRepo.upsertDaily({
    machineId, productionDate, ...totals, ...rounded(computeOee(totals)),
  }, { transaction });
  return totals;
}

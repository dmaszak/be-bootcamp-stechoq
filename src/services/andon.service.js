import { QueryTypes } from 'sequelize';
import {
  sequelize, Machine, ShiftSession, WorkOrder, Item, Shift, MonthlyPlan, MachineStateLog, ProductionCycle, DowntimeLog, Abnormality,
} from '../models/index.js';
import * as connectionRepo from '../repositories/connection.repository.js';
import * as oeeService from './oee.service.js';
import * as hub from '../realtime/hub.js';
import { AppError } from '../utils/helpers.js';
import { HOUR_MS, shiftWindow, planSegments, actualSegments } from './planning.js';

// Layar Andon (P9): keadaan penuh satu mesin, lalu perubahan.
//
//   snapshot     ack andon:subscribe, juga setiap kali layar berlangganan ulang
//   publish*     dipanggil SETELAH COMMIT oleh handler Shoot/state, REST
//                (start/finish shift, NG, batal WO), join/disconnect Playground,
//                dan cron; mengirim nilai mutlak lewat realtime/hub.js
//
// Semua KPI dari services/oee.service.js; FE hanya memformat.
// Cakupan "shift ini" = sesi shift yang sedang berjalan di mesin itu (satu WO).
// Mesin tanpa sesi berjalan: workOrder null ("Mesin idle"), angka 0, tabel dan grafik kosong.

const MACHINE_ATTRIBUTES = ['id', 'code', 'name', 'line'];
const SHIFT_MATCH_MS = 12 * HOUR_MS;

/** Mesin dari kode di URL layar ('mc-01' juga diterima). 404 MACHINE_NOT_FOUND bila tidak ada. */
export async function findMachine(code) {
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!normalized || normalized.length > 20) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Kode mesin wajib berupa teks, misalnya MC-01');
  }
  const machine = await Machine.findOne({ where: { code: normalized }, attributes: MACHINE_ATTRIBUTES });
  if (!machine) throw new AppError(404, 'MACHINE_NOT_FOUND', `Mesin ${normalized} tidak ditemukan`);
  return machine;
}

const findMachineById = (id) => Machine.findByPk(id, { attributes: MACHINE_ATTRIBUTES });

const openSession = (machineId) => ShiftSession.findOne({ where: { machineId, finishedAt: null } });

/** CT aktual Shoot terakhir sesi (detik, dua desimal) dari v_cycle_ct, atau null. */
export async function lastCtSec(shiftSessionId) {
  const [row] = await sequelize.query(
    `SELECT ct_actual_sec FROM v_cycle_ct WHERE shift_session_id = :shiftSessionId
     ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    { replacements: { shiftSessionId }, type: QueryTypes.SELECT },
  );
  return row?.ct_actual_sec == null ? null : Math.round(Number(row.ct_actual_sec) * 100) / 100;
}

/** Work order sesi beserta item, shift, dan rencana bulanan. */
function loadWorkOrder(workOrderId) {
  return WorkOrder.findByPk(workOrderId, {
    include: [
      { model: Item, as: 'item', attributes: ['partNumber', 'partName'] },
      { model: Shift, as: 'shift', attributes: ['startTime', 'endTime'] },
      { model: MonthlyPlan, as: 'monthlyPlan', attributes: ['plannedQty', 'plannedCtSec', 'plannedDandoriMin'] },
    ],
  });
}

/**
 * Grafik Planning (4.6): baris monthly dan daily dari rencana, baris actual
 * dari log keadaan; jeda Running tanpa Shoot > 2 × CT rencana digambar idle.
 */
async function planning(session, workOrder, now) {
  const [stateLogs, cycles] = await Promise.all([
    MachineStateLog.findAll({
      where: { shiftSessionId: session.id }, attributes: ['id', 'state', 'startedAt', 'endedAt'], order: [['startedAt', 'ASC'], ['id', 'ASC']], raw: true,
    }),
    ProductionCycle.findAll({
      where: { shiftSessionId: session.id }, attributes: ['stateLogId', 'occurredAt'], order: [['occurredAt', 'ASC'], ['id', 'ASC']], raw: true,
    }),
  ]);
  const shots = new Map();
  for (const { stateLogId, occurredAt } of cycles) {
    const key = String(stateLogId);
    if (!shots.has(key)) shots.set(key, []);
    shots.get(key).push(new Date(occurredAt).getTime());
  }

  const startedAt = session.startedAt.getTime();
  const shiftRange = workOrder.shift ? shiftWindow(workOrder.productionDate, workOrder.shift) : null;
  // Jam shift hanya dipakai bila sesi memang berjalan di sekitar shift itu.
  // WO bertanggal lain yang dijalankan hari ini (data latihan) memakai waktu
  // start shift, agar sumbu grafik tidak terbentang berbulan-bulan.
  const shift = shiftRange && Math.abs(shiftRange.start - startedAt) <= SHIFT_MATCH_MS ? shiftRange : null;
  const planStart = shift?.start ?? startedAt;
  const ctSec = Number(workOrder.plannedCtSec);
  const monthly = workOrder.monthlyPlan && {
    start: planStart,
    dandoriMin: workOrder.monthlyPlan.plannedDandoriMin,
    qty: workOrder.monthlyPlan.plannedQty,
    ctSec: Number(workOrder.monthlyPlan.plannedCtSec),
  };

  return {
    teiji: shift ? new Date(shift.end).toISOString() : null,
    segments: [
      ...(monthly ? planSegments('monthly', monthly) : []),
      ...planSegments('daily', { start: planStart, dandoriMin: workOrder.plannedDandoriMin, qty: workOrder.planQty, ctSec }),
      ...actualSegments(stateLogs, { idleFrom: shift && shift.start < startedAt ? shift.start : null, shots, ctSec, now }),
    ],
  };
}

/** Abnormality yang sedang berjalan (mesin STOP), untuk panel status 4.5. */
async function runningAbnormality(machineId) {
  const open = await DowntimeLog.findOne({
    where: { machineId, endedAt: null, type: 'ABNORMALITY' },
    include: [{ model: Abnormality, as: 'abnormality', attributes: ['id', 'code', 'name'] }],
  });
  return open?.abnormality ? { ...open.abnormality.get({ plain: true }), since: open.startedAt } : null;
}

/** Angka yang berubah seiring waktu: tabel per jam, total downtime, grafik Planning. */
async function liveKpi(session, workOrder, now, { rows } = {}) {
  const date = new Date(now);
  const [hourly, downtimeSec, plan] = await Promise.all([
    rows ?? oeeService.hourlyRows(session, { now: date }),
    oeeService.shiftDowntimeSec(session, { now: date }),
    planning(session, workOrder, now),
  ]);
  return { hourly, downtimeSec, planning: plan };
}

/**
 * Keadaan penuh satu mesin, mengikuti panel 4.1–4.8. Bentuk (docs/INTEGRASI-FE.md):
 *   { ok, machine, workOrder, output, lastCtSec, state: { state, since, abnormality },
 *     isConnected, downtimeSec, hourly, planning: { teiji, segments }, serverTime }
 */
export async function snapshot(machine) {
  const now = Date.now();
  const [session, isConnected] = await Promise.all([openSession(machine.id), connectionRepo.isConnected(machine.id)]);
  const base = {
    ok: true,
    machine: { code: machine.code, name: machine.name, line: machine.line },
    isConnected,
  };

  if (!session) {
    const last = await ShiftSession.findOne({
      where: { machineId: machine.id }, order: [['finishedAt', 'DESC']], attributes: ['finishedAt'],
    });
    return {
      ...base,
      workOrder: null,
      output: 0,
      lastCtSec: null,
      state: { state: 'IDLE', since: last?.finishedAt ?? null, abnormality: null },
      downtimeSec: 0,
      hourly: [],
      planning: { teiji: null, segments: [] },
      serverTime: new Date().toISOString(),
    };
  }

  const workOrder = await loadWorkOrder(session.workOrderId);
  const [kpi, ct, abnormality] = await Promise.all([
    liveKpi(session, workOrder, now),
    lastCtSec(session.id),
    session.state === 'STOP' ? runningAbnormality(machine.id) : null,
  ]);

  return {
    ...base,
    workOrder: {
      number: workOrder.number,
      partNumber: workOrder.item.partNumber,
      partName: workOrder.item.partName,
      plannedQty: workOrder.planQty,
      plannedCtSec: Number(workOrder.plannedCtSec),
      plannedDandoriMin: workOrder.plannedDandoriMin,
    },
    output: session.output,
    lastCtSec: ct,
    state: { state: session.state, since: session.stateSince, abnormality },
    ...kpi,
    serverTime: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Perubahan ke layar (dipanggil setelah COMMIT, tidak ditunggu oleh ack)
// ---------------------------------------------------------------------------

// Error kiriman ke layar dicatat saja; tidak boleh menggagalkan Shoot atau REST
const quietly = (name, fn) => (...args) => fn(...args).catch((err) => console.error(`[andon] ${name}`, err));

/** Shoot baru (bukan kiriman ulang): output mutlak dan CT aktual terakhir. */
export const publishCycle = quietly('cycle', async ({ machineId, shiftSessionId, output, occurredAt }) => {
  const machine = await findMachineById(machineId);
  if (!machine || !hub.watching(machine.code)) return;
  hub.andon(machine.code, {
    type: 'cycle', output, lastCtSec: await lastCtSec(shiftSessionId), occurredAt: new Date(occurredAt).toISOString(),
  });
});

/**
 * Keadaan mesin berubah (event state, start/finish shift, batal WO). Abnormality
 * baru juga dikirim sebagai alert:line ke SEMUA layar, termasuk yang menonton mesin lain.
 */
export const publishState = quietly('state', async ({ machineId, state, since, event, abnormalityId }) => {
  const machine = await findMachineById(machineId);
  if (!machine) return;
  hub.andon(machine.code, { type: 'state', state, since: new Date(since).toISOString() });
  if (event === 'ABNORMALITY_START') {
    const abnormality = await Abnormality.findByPk(abnormalityId, { attributes: ['code', 'name'] });
    hub.alertLine({
      machineCode: machine.code,
      machineName: machine.name,
      abnormalityCode: abnormality?.code ?? null,
      abnormalityName: abnormality?.name ?? 'Abnormality',
      since: new Date(since).toISOString(),
    });
  }
});

/** Playground mesin itu tersambung atau terputus (join/disconnect /production). */
export const publishConnection = quietly('connection', async ({ machineId, isConnected }) => {
  const machine = await findMachineById(machineId);
  if (machine && hub.watching(machine.code)) hub.andon(machine.code, { type: 'connection', isConnected });
});

/**
 * Tabel per jam, total downtime, dan grafik Planning terbaru. Dari cron
 * (`rows` sudah dihitung refreshHourly) dan seketika setelah input NG.
 */
export const publishHourly = quietly('hourly', async (machineId, { rows } = {}) => {
  const machine = await findMachineById(machineId);
  if (!machine || !hub.watching(machine.code)) return;
  const session = await openSession(machineId);
  if (!session) {
    hub.andon(machine.code, { type: 'hourly', rows: [], downtimeSec: 0 });
    return;
  }
  const workOrder = await loadWorkOrder(session.workOrderId);
  const { hourly, downtimeSec, planning: plan } = await liveKpi(session, workOrder, Date.now(), { rows });
  hub.andon(machine.code, { type: 'hourly', rows: hourly, downtimeSec, planning: plan });
});

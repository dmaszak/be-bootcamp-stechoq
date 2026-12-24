import crypto from 'node:crypto';
import { Op } from 'sequelize';
import {
  sequelize, Machine, Shift, User, MachineItem, Item, Abnormality, ProductionSetup, Defect,
  WorkOrder, ShiftSession, MachineStateLog, DowntimeLog, ProductionCycle, DefectLog, OeeShift, OeeDaily,
} from '../../src/models/index.js';
import { shiftWindow } from '../../src/services/planning.js';
import { reportContext } from '../../src/services/machineState.js';
import * as oeeService from '../../src/services/oee.service.js';

// Data produksi tiruan untuk latihan laporan P10: beberapa hari, beberapa
// mesin, shift Pagi dan Malam, lengkap dengan dandori, abnormality, break
// (kadang lewat jadwal), Shoot dengan CT sedikit di atas rencana, dan NG.
//
// Baris ditulis langsung ke tabel yang sama dengan alur sungguhan (log
// keadaan, jeda, Shoot, NG), lalu KPI dikunci dengan oeeService.lockShift,
// fungsi yang sama dengan finish shift. Jadi laporan membaca data seperti
// data produksi biasa.
//
// Acak tapi bisa diulang: seed sama → data sama. Menjalankan ulang dengan
// prefix sama menghapus data lama prefix itu lebih dulu.

const MIN = 60_000;
const DAY_MS = 86_400_000;

/** PRNG kecil (mulberry32): angka 0–1 yang sama untuk seed yang sama. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Hapus data prefix ini (WO, sesi, dan semua turunannya), lalu rapikan oee_daily. */
export async function removeReportData(prefix) {
  return sequelize.transaction(async (transaction) => {
    const workOrders = await WorkOrder.findAll({ where: { number: { [Op.like]: `${prefix}-%` } }, attributes: ['id'], transaction });
    const workOrderIds = workOrders.map((row) => row.id);
    if (!workOrderIds.length) return 0;

    const affected = await OeeShift.findAll({
      attributes: ['machineId', 'productionDate'],
      include: [{ association: 'shiftSession', attributes: [], where: { workOrderId: workOrderIds } }],
      transaction,
    });
    // Sesi dihapus → Shoot, log, NG, oee_hourly, oee_shift ikut terhapus (CASCADE)
    await ShiftSession.destroy({ where: { workOrderId: workOrderIds }, transaction });
    await WorkOrder.destroy({ where: { id: workOrderIds }, transaction });

    const keys = new Map(affected.map((row) => [`${row.machineId}|${row.productionDate}`, row]));
    for (const { machineId, productionDate } of keys.values()) {
      const left = await OeeShift.count({ where: { machineId, productionDate }, transaction });
      if (left) await oeeService.refreshDaily(machineId, productionDate, { transaction });
      else await OeeDaily.destroy({ where: { machineId, productionDate }, transaction });
    }
    return workOrderIds.length;
  });
}

/**
 * Susun keadaan satu shift: dandori di awal, break di tengah, 0–3
 * abnormality acak, sisanya RUNNING. Hasil: [{ state, start, end, … }].
 */
function timeline(rand, { start, end, breakMinutes, setups, abnormalities }) {
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const minutes = (min, max) => Math.round((min + rand() * (max - min)) * MIN);
  const stops = [];

  const setup = pick(setups);
  stops.push({ state: 'SETUP', at: start, duration: minutes(setup.standardMinutes * 0.7, setup.standardMinutes * 1.5), productionSetupId: setup.id });
  // Break di tengah shift; sesekali lewat jadwal 3–10 menit
  const overrun = rand() < 0.3 ? minutes(3, 10) : 0;
  stops.push({ state: 'BREAK', at: start + Math.round((end - start) / 2 / MIN) * MIN, duration: breakMinutes * MIN + overrun });
  const abnormalityCount = Math.floor(rand() * 4);
  for (let i = 0; i < abnormalityCount; i += 1) {
    stops.push({
      state: 'STOP',
      at: start + Math.round((0.1 + rand() * 0.8) * (end - start) / MIN) * MIN,
      duration: minutes(5, 30),
      abnormalityId: pick(abnormalities).id,
    });
  }
  stops.sort((a, b) => a.at - b.at);

  const segments = [];
  let cursor = start;
  for (const stop of stops) {
    const at = Math.max(stop.at, cursor);
    if (at >= end - 10 * MIN) continue;
    if (at > cursor) segments.push({ state: 'RUNNING', start: cursor, end: at });
    const stopEnd = Math.min(at + stop.duration, end);
    segments.push({ ...stop, start: at, end: stopEnd });
    cursor = stopEnd;
  }
  if (cursor < end) segments.push({ state: 'RUNNING', start: cursor, end });
  return segments;
}

const DOWNTIME_TYPE = { STOP: 'ABNORMALITY', BREAK: 'BREAK', SETUP: 'SETUP' };

/**
 * @param {object} options
 * @param {string}   options.from       tanggal produksi pertama (YYYY-MM-DD)
 * @param {number}   options.days       jumlah hari
 * @param {string[]} options.machines   kode mesin
 * @param {string[]} options.shifts     nama shift
 * @param {string}   options.prefix     awalan nomor WO, penanda data tiruan
 * @param {number}   options.seed
 */
export async function generateReportData({
  from, days = 7, machines = ['MC-01', 'MC-02'], shifts = ['Pagi', 'Malam'], prefix = 'DEMO', seed = 10,
} = {}) {
  const rand = random(seed);
  await removeReportData(prefix);

  const [machineRows, shiftRows, operator, setups, abnormalities, defects] = await Promise.all([
    Machine.findAll({ where: { code: machines }, order: [['code', 'ASC']] }),
    Shift.findAll({ where: { name: shifts }, order: [['startTime', 'ASC']] }),
    User.findOne({ where: { email: 'operator@contoh.id' } }),
    ProductionSetup.findAll({ where: { isActive: true }, order: [['id', 'ASC']] }),
    Abnormality.findAll({ where: { isActive: true }, order: [['id', 'ASC']] }),
    Defect.findAll({ where: { isActive: true }, order: [['id', 'ASC']] }),
  ]);
  if (machineRows.length !== machines.length) throw new Error(`Mesin tidak lengkap: ${machines.join(', ')}`);
  if (shiftRows.length !== shifts.length) throw new Error(`Shift tidak lengkap: ${shifts.join(', ')}`);

  const itemsOf = new Map();
  for (const machine of machineRows) {
    const links = await MachineItem.findAll({ where: { machineId: machine.id }, order: [['itemId', 'ASC']] });
    const items = await Item.findAll({ where: { id: links.map((link) => link.itemId), isActive: true }, order: [['id', 'ASC']] });
    if (!items.length) throw new Error(`Mesin ${machine.code} belum punya part aktif`);
    itemsOf.set(machine.id, items);
  }

  const summary = { sessions: 0, cycles: 0, downtime: 0, defects: 0 };
  for (let day = 0; day < days; day += 1) {
    const productionDate = addDays(from, day);
    for (const machine of machineRows) {
      // Mesin dengan beberapa part berganti part per hari: filter part ada isinya
      const items = itemsOf.get(machine.id);
      const item = items[day % items.length];
      for (const shift of shiftRows) {
        const counts = await generateSession(rand, {
          prefix, productionDate, machine, shift, item, operator, setups, abnormalities, defects,
        });
        summary.sessions += 1;
        summary.cycles += counts.cycles;
        summary.downtime += counts.downtime;
        summary.defects += counts.defects;
      }
    }
  }
  return summary;
}

async function generateSession(rand, { prefix, productionDate, machine, shift, item, operator, setups, abnormalities, defects }) {
  const { start, end } = shiftWindow(productionDate, shift);
  const ctSec = Number(item.plannedCtSec);
  const availableSec = (end - start) / 1000 - shift.breakMinutes * 60;
  const segments = timeline(rand, { start, end, breakMinutes: shift.breakMinutes, setups, abnormalities });

  return sequelize.transaction(async (transaction) => {
    const workOrder = await WorkOrder.create({
      number: `${prefix}-${productionDate.replaceAll('-', '')}-${machine.code}-${shift.id}`,
      productionDate,
      shiftId: shift.id,
      machineId: machine.id,
      itemId: item.id,
      planQty: Math.floor(availableSec / ctSec),
      plannedCtSec: ctSec,
      status: 'FINISHED',
    }, { transaction });
    const session = await ShiftSession.create({
      workOrderId: workOrder.id,
      machineId: machine.id,
      operatorId: operator?.id ?? null,
      startedAt: new Date(start),
      finishedAt: new Date(end),
      state: 'IDLE',
      stateSince: new Date(end),
      productionDate,
      shiftId: shift.id,
      itemId: item.id,
    }, { transaction });
    const context = reportContext(session);

    const logs = await MachineStateLog.bulkCreate(segments.map((segment) => ({
      machineId: machine.id, shiftSessionId: session.id, state: segment.state,
      startedAt: new Date(segment.start), endedAt: new Date(segment.end),
    })), { transaction, returning: true });

    const downtime = segments.filter((segment) => segment.state !== 'RUNNING').map((segment) => ({
      ...context,
      shiftSessionId: session.id,
      type: DOWNTIME_TYPE[segment.state],
      abnormalityId: segment.abnormalityId ?? null,
      productionSetupId: segment.productionSetupId ?? null,
      startedAt: new Date(segment.start),
      endedAt: new Date(segment.end),
      durationSec: (segment.end - segment.start) / 1000,
    }));
    await DowntimeLog.bulkCreate(downtime, { transaction });

    // Shoot: CT 0–35% di atas rencana (kehilangan kecepatan kecil), per segmen RUNNING
    const cycles = [];
    segments.forEach((segment, index) => {
      if (segment.state !== 'RUNNING') return;
      let at = segment.start + ctSec * 1000;
      while (at <= segment.end) {
        cycles.push({
          ...context,
          shiftSessionId: session.id,
          messageId: crypto.randomUUID(),
          occurredAt: new Date(at),
          receivedAt: new Date(at),
          outputAfter: cycles.length + 1,
          stateLogId: logs[index].id,
        });
        at += Math.round(ctSec * (1 + rand() * 0.35) * 1000);
      }
    });
    await ProductionCycle.bulkCreate(cycles, { transaction });
    await session.update({ output: cycles.length, lastCycleAt: cycles.at(-1)?.occurredAt ?? null }, { transaction });

    // NG 0,5–4% dari actual, dibagi ke 1–3 laporan dengan jenis acak
    let ngLeft = Math.round(cycles.length * (0.005 + rand() * 0.035));
    const defectRows = [];
    while (ngLeft > 0 && defects.length) {
      const qty = defectRows.length === 2 ? ngLeft : Math.max(1, Math.round(ngLeft * (0.3 + rand() * 0.7)));
      defectRows.push({
        ...context,
        shiftSessionId: session.id,
        defectId: defects[Math.floor(rand() * defects.length)].id,
        qty,
        reportedBy: operator?.id ?? null,
        occurredAt: new Date(start + Math.round(rand() * (end - start))),
      });
      ngLeft -= qty;
    }
    await DefectLog.bulkCreate(defectRows, { transaction });

    // KPI dikunci dengan fungsi yang sama dengan finish shift
    await oeeService.lockShift(session, { transaction });
    return { cycles: cycles.length, downtime: downtime.length, defects: defectRows.length };
  });
}

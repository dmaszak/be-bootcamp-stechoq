import { Op } from 'sequelize';
import {
  sequelize, WorkOrder, WorkOrderHistory, MonthlyPlan, ShiftSession, Machine, Item, Shift, User, MachineItem,
} from '../models/index.js';
import * as userRepo from '../repositories/user.repository.js';
import { WO_ACTIONS, WO_STATUS_LABELS } from '../constants.js';
import { AppError, parsePagination, parseWith } from '../utils/helpers.js';
import { workOrderCreateSchema, workOrderGenerateSchema, reasonSchema } from '../validators/index.js';
import { closeSessionLogs } from './machineState.js';
import * as oeeService from './oee.service.js';
import { publishState } from './andon.service.js';

// RBAC menjawab "boleh membaca work order?". Fungsi di sini menjawab
// pertanyaan berikutnya: "work order yang mana?" (filter baris).
//
// Data milik siapa ditentukan dari token yang sudah diverifikasi server
// (actor.sub), bukan dari parameter yang dikirim klien.
//
// Yang menentukan adalah izin workorder:read_all, bukan nama peran. Dengan
// begitu mengganti nama peran Operator atau membuat peran baru tidak
// membuka work order semua mesin secara tidak sengaja.
//
// P6 menambah: buat WO, bentuk WO harian dari rencana bulanan, dan
// perpindahan status (submit, approve, reject, cancel) dengan riwayat.

export const include = [
  { model: Machine, as: 'machine', attributes: ['id', 'code', 'name'] },
  { model: Item, as: 'item', attributes: ['id', 'partNumber', 'partName', 'plannedCtSec'] },
  { model: Shift, as: 'shift', attributes: ['id', 'name', 'startTime', 'endTime'] },
];

export const present = (row) => row.toJSON();

/** Filter mesin sesuai izin. Tanpa workorder:read_all, dibatasi ke mesin yang dipegang. */
async function machineScope(actor, permissions, requestedMachineId) {
  if (!permissions.has('workorder:read_all')) {
    // ?machineId dari klien diabaikan
    return { machineId: await userRepo.findMachineIds(actor.sub) };
  }
  return requestedMachineId ? { machineId: Number(requestedMachineId) || 0 } : {};
}

export async function list(actor, permissions, query = {}) {
  const pagination = parsePagination(query);
  const where = await machineScope(actor, permissions, query.machineId);
  if (query.status) where.status = String(query.status);
  if (query.productionDate) where.productionDate = String(query.productionDate);
  const search = String(query.search ?? '').trim();
  if (search) {
    where[Op.or] = ['number', '$machine.code$', '$machine.name$', '$item.part_number$', '$item.part_name$']
      .map((field) => ({ [field]: { [Op.iLike]: `%${search}%` } }));
  }

  const { rows, count } = await WorkOrder.findAndCountAll({
    where,
    include,
    limit: pagination.limit,
    offset: pagination.offset,
    order: [['productionDate', 'DESC'], ['number', 'ASC']],
  });
  return { rows: rows.map(present), meta: { page: pagination.page, limit: pagination.limit, total: count } };
}

async function findVisible(actor, permissions, id, { transaction, lock } = {}) {
  const where = { id, ...(await machineScope(actor, permissions)) };
  const row = await WorkOrder.findOne({ where, transaction, lock });
  // Work order mesin lain dijawab 404, bukan 403, agar keberadaannya tidak bocor
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Work order tidak ditemukan');
  return row;
}

const historyInclude = {
  model: WorkOrderHistory,
  as: 'history',
  attributes: ['id', 'action', 'fromStatus', 'toStatus', 'reason', 'createdAt'],
  include: [{ model: User, as: 'user', attributes: ['id', 'name'] }],
};

/** Detail WO beserta riwayat status (urut dari yang paling lama). */
export async function getById(actor, permissions, id) {
  const { id: visibleId } = await findVisible(actor, permissions, id);
  const row = await WorkOrder.findByPk(visibleId, {
    include: [...include, historyInclude],
    order: [[{ model: WorkOrderHistory, as: 'history' }, 'id', 'ASC']],
  });
  return present(row);
}

/** WO dalam bentuk respons (tanpa riwayat), dipakai juga oleh sesi shift. */
export async function reload(id, { transaction } = {}) {
  return present(await WorkOrder.findByPk(id, { include, transaction }));
}

export function recordHistory(workOrder, { action, fromStatus, reason = null, userId }, { transaction }) {
  return WorkOrderHistory.create({
    workOrderId: workOrder.id, action, fromStatus, toStatus: workOrder.status, reason, userId,
  }, { transaction });
}

// ---------------------------------------------------------------------------
// Nomor WO: PROD-YYYYMMDD-NNNN, berurutan per tanggal produksi
// ---------------------------------------------------------------------------

/**
 * Wajib dipanggil di dalam transaksi. Advisory lock per tanggal membuat dua
 * pembuatan WO bersamaan untuk tanggal yang sama menunggu bergiliran, sehingga
 * tidak pernah mendapat nomor yang sama.
 */
async function nextNumbers(productionDate, count, transaction) {
  const prefix = `PROD-${productionDate.replaceAll('-', '')}-`;
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', {
    replacements: { key: `work-order-number:${productionDate}` }, transaction,
  });
  const last = await WorkOrder.max('number', { where: { number: { [Op.like]: `${prefix}%` } }, transaction });
  const start = last ? Number(last.slice(prefix.length)) + 1 : 1;
  return Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(4, '0')}`);
}

// ---------------------------------------------------------------------------
// Buat WO manual
// ---------------------------------------------------------------------------

const issue = (field, message) => ({ path: [field], message, code: 'custom' });

export async function create(actor, body) {
  const data = parseWith(workOrderCreateSchema, body);

  return sequelize.transaction(async (transaction) => {
    // Berurutan, bukan Promise.all: satu transaksi = satu koneksi basis data
    const machine = await Machine.findByPk(data.machineId, { transaction });
    const item = await Item.findByPk(data.itemId, { transaction });
    const shift = await Shift.findByPk(data.shiftId, { transaction });
    const issues = [];
    if (!machine?.isActive) issues.push(issue('machineId', 'Mesin tidak ditemukan atau nonaktif'));
    if (!item?.isActive) issues.push(issue('itemId', 'Part tidak ditemukan atau nonaktif'));
    if (!shift?.isActive) issues.push(issue('shiftId', 'Shift tidak ditemukan atau nonaktif'));
    if (machine && item && !(await MachineItem.findOne({ where: { machineId: machine.id, itemId: item.id }, transaction }))) {
      issues.push(issue('itemId', `Part ${item.partNumber} tidak terdaftar di mesin ${machine.code}`));
    }
    if (issues.length > 0) throw new AppError(400, 'VALIDATION_ERROR', 'Data tidak valid', issues);

    const [number] = await nextNumbers(data.productionDate, 1, transaction);
    const row = await WorkOrder.create({
      ...data,
      number,
      plannedCtSec: data.plannedCtSec ?? item.plannedCtSec,
      status: 'DRAFT',
    }, { transaction });
    await recordHistory(row, { action: 'CREATE', fromStatus: null, userId: actor.sub }, { transaction });
    return reload(row.id, { transaction });
  });
}

// ---------------------------------------------------------------------------
// Bentuk WO harian dari rencana bulanan
// ---------------------------------------------------------------------------

/**
 * Satu WO DRAFT untuk setiap baris rencana di tanggal itu. Baris yang sudah
 * punya WO (tanggal, mesin, shift, dan item sama, selain yang ditolak atau
 * dibatalkan) dilewati, jadi aman dipanggil ulang.
 */
export async function generate(actor, body) {
  const { productionDate } = parseWith(workOrderGenerateSchema, body);

  return sequelize.transaction(async (transaction) => {
    const plans = await MonthlyPlan.findAll({
      where: { productionDate },
      include: [{ model: Machine, as: 'machine', attributes: ['code'] }],
      order: [[{ model: Machine, as: 'machine' }, 'code', 'ASC'], ['shiftId', 'ASC']],
      transaction,
    });
    const existing = await WorkOrder.findAll({
      where: { productionDate, status: { [Op.notIn]: ['REJECTED', 'CANCELLED'] } },
      attributes: ['machineId', 'shiftId', 'itemId'],
      transaction,
    });
    const key = (row) => `${row.machineId}:${row.shiftId}:${row.itemId}`;
    const taken = new Set(existing.map(key));
    const todo = plans.filter((plan) => !taken.has(key(plan)));

    const numbers = await nextNumbers(productionDate, todo.length, transaction);
    const created = [];
    for (const [index, plan] of todo.entries()) {
      const row = await WorkOrder.create({
        number: numbers[index],
        productionDate,
        shiftId: plan.shiftId,
        machineId: plan.machineId,
        itemId: plan.itemId,
        monthlyPlanId: plan.id,
        planQty: plan.plannedQty,
        plannedCtSec: plan.plannedCtSec,
        plannedDandoriMin: plan.plannedDandoriMin,
        status: 'DRAFT',
      }, { transaction });
      await recordHistory(row, { action: 'GENERATE', fromStatus: null, userId: actor.sub }, { transaction });
      created.push(await reload(row.id, { transaction }));
    }
    return { rows: created, meta: { created: created.length, skipped: plans.length - todo.length } };
  });
}

// ---------------------------------------------------------------------------
// Perpindahan status: submit, approve, reject, cancel
// ---------------------------------------------------------------------------

export function invalidTransition(status, verb, action) {
  return new AppError(409, 'INVALID_TRANSITION',
    `Work order berstatus ${WO_STATUS_LABELS[status] ?? status} tidak bisa ${verb}`,
    { status, action });
}

/**
 * Izin aksi sudah diperiksa di route (WO_ACTIONS[action].permission).
 * Urutan pemeriksaan: WO terlihat (404) → alasan (400) → status (409).
 */
export async function transition(actor, permissions, id, action, body) {
  const rule = WO_ACTIONS[action];
  const { reason } = parseWith(reasonSchema, body);

  let closedSession = null;
  const updated = await sequelize.transaction(async (transaction) => {
    // FOR UPDATE: dua Supervisor yang menekan bersamaan diproses bergiliran;
    // yang kedua melihat status baru dan mendapat INVALID_TRANSITION
    const row = await findVisible(actor, permissions, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (rule.needsReason && !reason) throw new AppError(400, 'REASON_REQUIRED', 'Alasan wajib diisi');
    if (!rule.from.includes(row.status)) throw invalidTransition(row.status, rule.verb, action);

    const fromStatus = row.status;
    await row.update({
      status: rule.to,
      ...(rule.needsReason ? { statusReason: reason } : {}),
    }, { transaction });
    await recordHistory(row, {
      action: action.toUpperCase(), fromStatus, reason: rule.needsReason ? reason : null, userId: actor.sub,
    }, { transaction });

    // WO yang dibatalkan saat produksi berjalan: sesi shift-nya ikut ditutup,
    // sehingga Shoot berikutnya dari Playground dijawab SESSION_CLOSED
    if (fromStatus === 'IN_PROGRESS') {
      const now = new Date();
      const open = await ShiftSession.findOne({ where: { workOrderId: row.id, finishedAt: null }, transaction, lock: transaction.LOCK.UPDATE });
      if (open) {
        await open.update({ finishedAt: now, state: 'IDLE', stateSince: now }, { transaction });
        await closeSessionLogs(open.id, now, { transaction });
        // Sama dengan finish shift: KPI sesi dikunci (P9)
        await oeeService.lockShift(open, { transaction });
        closedSession = open;
      }
    }
    return reload(row.id, { transaction });
  });
  // Layar Andon mesin itu kembali "Mesin idle" (setelah COMMIT)
  if (closedSession) {
    publishState({ machineId: closedSession.machineId, state: 'IDLE', since: closedSession.stateSince });
  }
  return updated;
}

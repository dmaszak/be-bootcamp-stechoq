import { UniqueConstraintError } from 'sequelize';
import { sequelize, ShiftSession, WorkOrder, Defect, DefectLog } from '../models/index.js';
import * as userRepo from '../repositories/user.repository.js';
import * as workOrderService from './workOrder.service.js';
import { openFirstLog, closeSessionLogs, sessionTotals, reportContext, wibDate } from './machineState.js';
import * as oeeService from './oee.service.js';
import { publishState as publishAndonState, publishHourly } from './andon.service.js';
import { WO_STATUS_LABELS } from '../constants.js';
import { AppError, parsePagination, parseWith } from '../utils/helpers.js';
import { startSessionSchema, defectReportSchema } from '../validators/index.js';

// Sesi shift: start shift → Shoot dan perubahan keadaan → finish shift.
//   start/finish dan input NG lewat REST (jarang, butuh jawaban lengkap)
//   Shoot dan event `state` lewat Socket.IO /production
//     (src/realtime/production.js → src/services/handlers/*.handler.js)
//
// Operator hanya boleh menjalankan mesin yang dipegangnya (user_machines).
// Sesi mesin lain dijawab 404, sama seperti work order.

export { CLOCK_SKEW_MS } from './machineState.js';

/**
 * Bentuk sesi untuk FE. `ng` dan `totals` (detik STOP/BREAK/SETUP yang sudah
 * selesai) dipakai Playground untuk memulihkan panel ringkasan setelah muat ulang.
 */
async function present(session, { transaction } = {}) {
  const { id, workOrderId, machineId, operatorId, startedAt, finishedAt, state, stateSince, output } = session;
  const [workOrder, { ng, totals }] = await Promise.all([
    workOrderService.reload(workOrderId, { transaction }),
    sessionTotals(id, { transaction }),
  ]);
  return { id, workOrderId, machineId, operatorId, startedAt, finishedAt, state, stateSince, output, ng, totals, workOrder };
}

/** Sesi yang boleh disentuh pengguna ini; 404 bila tidak ada atau mesin lain. */
async function findOwn(userId, id, { transaction, lock } = {}) {
  const machineIds = await userRepo.findMachineIds(userId, { transaction });
  const session = await ShiftSession.findOne({ where: { id, machineId: machineIds }, transaction, lock });
  if (!session) throw new AppError(404, 'NOT_FOUND', 'Sesi shift tidak ditemukan');
  return session;
}

const sessionClosed = () => new AppError(409, 'SESSION_CLOSED', 'Sesi shift sudah diakhiri');

async function machineBusy(machineId, transaction) {
  const open = await ShiftSession.findOne({ where: { machineId, finishedAt: null }, attributes: ['id'], transaction });
  return new AppError(409, 'MACHINE_BUSY', 'Mesin masih punya sesi shift yang belum diakhiri',
    open ? { shiftSessionId: open.id } : null);
}

/** Layar Andon diberi tahu setelah COMMIT; keadaan penuh berikutnya memuat WO/sesi baru. */
const publishState = (session) => publishAndonState({
  machineId: session.machineId, state: session.state, since: session.stateSince,
});

export async function start(actor, body) {
  const { workOrderId } = parseWith(startSessionSchema, body);

  try {
    const started = await sequelize.transaction(async (transaction) => {
      const machineIds = await userRepo.findMachineIds(actor.sub, { transaction });
      const workOrder = await WorkOrder.findOne({
        where: { id: workOrderId, machineId: machineIds }, transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!workOrder) throw new AppError(404, 'NOT_FOUND', 'Work order tidak ditemukan');
      if (workOrder.status !== 'APPROVED') {
        throw new AppError(409, 'INVALID_TRANSITION',
          `Work order berstatus ${WO_STATUS_LABELS[workOrder.status]} tidak bisa dimulai; hanya work order Disetujui`,
          { status: workOrder.status, action: 'start' });
      }
      const open = await ShiftSession.findOne({ where: { machineId: workOrder.machineId, finishedAt: null }, transaction });
      if (open) throw await machineBusy(workOrder.machineId, transaction);

      const now = new Date();
      const session = await ShiftSession.create({
        workOrderId,
        machineId: workOrder.machineId,
        operatorId: actor.sub,
        startedAt: now,
        state: 'RUNNING', // keadaan awal setelah start shift: Shoot langsung bisa dikirim
        stateSince: now,
        // Konteks laporan P10: tanggal produksi = tanggal mulai dalam WIB (sama dengan oee_shift)
        productionDate: wibDate(now),
        shiftId: workOrder.shiftId,
        itemId: workOrder.itemId,
      }, { transaction });
      await openFirstLog(session, { transaction });

      await workOrder.update({ status: 'IN_PROGRESS' }, { transaction });
      await workOrderService.recordHistory(workOrder, { action: 'START', fromStatus: 'APPROVED', userId: actor.sub }, { transaction });
      return present(session, { transaction });
    });
    publishState(started);
    return started;
  } catch (err) {
    // Dua start shift bersamaan di mesin yang sama: indeks unik sesi terbuka
    // per mesin menolak yang kedua
    if (err instanceof UniqueConstraintError) {
      const workOrder = await WorkOrder.findByPk(workOrderId, { attributes: ['machineId'] });
      throw await machineBusy(workOrder?.machineId);
    }
    throw err;
  }
}

export async function finish(actor, id) {
  const finished = await sequelize.transaction(async (transaction) => {
    const session = await findOwn(actor.sub, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (session.finishedAt) throw sessionClosed();

    // Keadaan dan jeda yang masih berjalan (misalnya finish saat Break) ditutup di sini
    const now = new Date();
    await session.update({ finishedAt: now, state: 'IDLE', stateSince: now }, { transaction });
    await closeSessionLogs(session.id, now, { transaction });
    // KPI final dikunci di transaksi yang sama (P9): oee_hourly terakhir,
    // oee_shift dengan locked_at, oee_daily tanggal produksi itu
    await oeeService.lockShift(session, { transaction });

    const workOrder = await WorkOrder.findByPk(session.workOrderId, { transaction, lock: transaction.LOCK.UPDATE });
    if (workOrder.status === 'IN_PROGRESS') {
      await workOrder.update({ status: 'FINISHED' }, { transaction });
      await workOrderService.recordHistory(workOrder, { action: 'FINISH', fromStatus: 'IN_PROGRESS', userId: actor.sub }, { transaction });
    }
    return present(session, { transaction });
  });
  publishState(finished);
  return finished;
}

export async function getById(actor, id) {
  return present(await findOwn(actor.sub, id));
}

/** ?open=true: sesi yang belum diakhiri di mesin pengguna (memulihkan Playground, P7). */
export async function list(actor, query = {}) {
  const pagination = parsePagination(query);
  const where = { machineId: await userRepo.findMachineIds(actor.sub) };
  if (query.open === 'true') where.finishedAt = null;

  const { rows, count } = await ShiftSession.findAndCountAll({
    where, order: [['startedAt', 'DESC']], limit: pagination.limit, offset: pagination.offset,
  });
  return {
    rows: await Promise.all(rows.map((row) => present(row))),
    meta: { page: pagination.page, limit: pagination.limit, total: count },
  };
}

/**
 * Input NG (P7): POST /shift-sessions/:id/defects { defectId, qty, note? }.
 * Lewat REST, bukan antrean, karena aturan "NG tidak melebihi actual" harus
 * bisa ditolak seketika di depan operator. Baris sesi dikunci, sehingga dua
 * laporan NG bersamaan tidak sama-sama lolos pemeriksaan.
 */
export async function reportDefect(actor, id, body) {
  const { defectId, qty, note } = parseWith(defectReportSchema, body);

  let machineId;
  const reported = await sequelize.transaction(async (transaction) => {
    const session = await findOwn(actor.sub, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (session.finishedAt) throw sessionClosed();
    machineId = session.machineId;

    const defect = await Defect.findOne({ where: { id: defectId, isActive: true }, attributes: ['id', 'code', 'name'], transaction });
    if (!defect) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Jenis defect tidak ditemukan atau nonaktif',
        [{ path: ['defectId'], message: 'Jenis defect tidak ditemukan atau nonaktif' }]);
    }

    const actual = session.output;
    const ng = (await DefectLog.sum('qty', { where: { shiftSessionId: session.id }, transaction })) || 0;
    if (ng + qty > actual) {
      const maxQty = Math.max(0, actual - ng);
      throw new AppError(422, 'NG_EXCEEDS_ACTUAL',
        `NG melebihi actual. NG maksimal ${maxQty} pcs (actual ${actual}, NG tercatat ${ng})`, { actual, ng, maxQty });
    }

    const row = await DefectLog.create({
      ...reportContext(session),
      shiftSessionId: session.id, defectId, qty, note, reportedBy: actor.sub, occurredAt: new Date(),
    }, { transaction });
    return {
      id: row.id, shiftSessionId: row.shiftSessionId, defectId, qty, note, occurredAt: row.occurredAt, createdAt: row.createdAt,
      ngTotal: ng + qty, defect: defect.get({ plain: true }),
    };
  });
  // NG mengubah kolom NG dan Quality di tabel per jam Andon: kirim seketika,
  // tanpa menunggu cron
  publishHourly(machineId);
  return reported;
}

// ---------------------------------------------------------------------------
// Dipakai Socket.IO /production
// ---------------------------------------------------------------------------

/**
 * Sesi untuk event socket: ada, milik mesin pengguna, dan belum ditutup.
 * Sesi yang sudah ditutup tidak dapat dibuka kembali (aturan 2.10).
 */
export async function assertOpen(machineIds, shiftSessionId) {
  const session = await ShiftSession.findOne({ where: { id: shiftSessionId, machineId: machineIds } });
  if (!session) throw new AppError(404, 'NOT_FOUND', 'Sesi shift tidak ditemukan');
  if (session.finishedAt) throw sessionClosed();
  return session;
}

/** join: keadaan terkini untuk layar Playground (juga setelah muat ulang). */
export async function joinInfo(session) {
  const { ng, totals } = await sessionTotals(session.id);
  return { output: session.output, ng, state: session.state, since: session.stateSince, totals };
}

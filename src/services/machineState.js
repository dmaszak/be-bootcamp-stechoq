import { Op, fn, col } from 'sequelize';
import { ShiftSession, MachineStateLog, DowntimeLog, DefectLog } from '../models/index.js';
import { STATE_RULES, DOWNTIME_STATE, MACHINE_STATE_LABELS } from '../constants.js';
import { AppError } from '../utils/helpers.js';

// Mesin keadaan (P7). Mesin selalu berada di tepat satu keadaan; setiap
// perpindahan menutup satu baris machine_state_logs dan membuka berikutnya,
// sehingga durasi tiap keadaan bisa dijumlahkan dari log.
//
// Dipakai REST (start/finish shift, batal WO) dan event socket `state`/`shoot`.

export const RULES = STATE_RULES;

// Toleransi selisih jam tablet dan server untuk occurredAt
export const CLOCK_SKEW_MS = 60_000;

/**
 * Aturan perpindahan untuk `event` dari keadaan `state`, atau null bila
 * tidak sah. Fungsi murni, diuji tanpa basis data.
 *   transition('RUNNING', 'BREAK_START') → { from: 'RUNNING', to: 'BREAK', downtimeType: 'BREAK', ... }
 *   transition('STOP', 'BREAK_START')    → null
 */
export function transition(state, event) {
  const rule = RULES[event];
  return rule && rule.from === state ? rule : null;
}

export const stateLabel = (state) => MACHINE_STATE_LABELS[state ?? 'IDLE'] ?? state;

/** Detik antara dua waktu, dua angka di belakang koma, tidak negatif. */
export const secondsBetween = (from, to) => Math.max(0, Math.round((to - from) / 10) / 100);

/**
 * Konteks laporan (P10) yang disalin dari sesi ke setiap baris fakta:
 * Shoot, jeda, dan NG. Filter laporan lalu cukup membaca kolom tabel itu sendiri.
 */
export const reportContext = (session) => ({
  machineId: session.machineId,
  productionDate: session.productionDate,
  shiftId: session.shiftId,
  itemId: session.itemId,
});

/** Tanggal dinding WIB ('yyyy-MM-dd') dari sebuah waktu; WIB = UTC+7 tanpa musim. */
export const wibDate = (at) => new Date(new Date(at).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

/**
 * Sesi untuk event socket, dikunci sampai transaksi selesai (SELECT … FOR UPDATE).
 * Kunci baris sesi membuat event satu mesin diproses bergiliran, juga bila
 * BE berjalan di lebih dari satu proses.
 */
export async function lockOpenSession(shiftSessionId, transaction) {
  const session = await ShiftSession.findByPk(shiftSessionId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!session) throw new AppError(404, 'NOT_FOUND', 'Sesi shift tidak ditemukan');
  if (session.finishedAt) throw new AppError(409, 'SESSION_CLOSED', 'Sesi shift sudah diakhiri');
  return session;
}

/**
 * Waktu kejadian dari tablet → Date yang boleh dipakai.
 *   - lebih dari 60 detik di masa depan          422 INVALID_TIME
 *   - lebih dari 60 detik sebelum shift dimulai   422 INVALID_TIME
 *   - sedikit sebelum startedAt (jam tablet tertinggal) dianggap tepat saat start
 */
export function eventTime(session, occurredAt) {
  const at = new Date(occurredAt);
  if (at.getTime() > Date.now() + CLOCK_SKEW_MS) {
    throw new AppError(422, 'INVALID_TIME', 'Waktu kejadian berada di masa depan; periksa jam tablet');
  }
  if (at.getTime() < session.startedAt.getTime() - CLOCK_SKEW_MS) {
    throw new AppError(422, 'INVALID_TIME', 'Waktu kejadian sebelum shift dimulai');
  }
  return at < session.startedAt ? new Date(session.startedAt) : at;
}

/** Start shift: keadaan pertama sesi adalah RUNNING sejak startedAt. */
export function openFirstLog(session, { transaction }) {
  return MachineStateLog.create({
    machineId: session.machineId, shiftSessionId: session.id, state: 'RUNNING', startedAt: session.startedAt,
  }, { transaction });
}

/**
 * Tutup jeda yang sedang berjalan (bila ada) dan isi durasinya. Jam tablet
 * boleh sedikit lebih cepat dari server, jadi waktu tutup tidak pernah lebih
 * awal dari waktu mulai.
 */
export async function closeOpenDowntime(where, at, { transaction }) {
  const open = await DowntimeLog.findOne({ where: { ...where, endedAt: null }, transaction });
  if (open) {
    const end = at < open.startedAt ? open.startedAt : at;
    await open.update({ endedAt: end, durationSec: secondsBetween(open.startedAt, end) }, { transaction });
  }
  return open;
}

/** Finish shift atau batal WO (jam server): keadaan dan jeda yang masih berjalan ditutup. */
export async function closeSessionLogs(shiftSessionId, at, { transaction }) {
  const current = await MachineStateLog.findOne({ where: { shiftSessionId, endedAt: null }, transaction });
  if (current) await current.update({ endedAt: at < current.startedAt ? current.startedAt : at }, { transaction });
  await closeOpenDowntime({ shiftSessionId }, at, { transaction });
}

/**
 * Angka sesi dari log, untuk memulihkan layar Playground setelah muat ulang:
 *   ng      total NG (defect_logs)
 *   totals  detik keadaan STOP, BREAK, SETUP yang SUDAH selesai. Keadaan
 *           yang sedang berjalan dihitung FE dari state + since.
 */
export async function sessionTotals(shiftSessionId, { transaction } = {}) {
  const [rows, ng] = await Promise.all([
    DowntimeLog.findAll({
      where: { shiftSessionId, endedAt: { [Op.ne]: null } },
      attributes: ['type', [fn('SUM', col('duration_sec')), 'sec']],
      group: ['type'],
      raw: true,
      transaction,
    }),
    DefectLog.sum('qty', { where: { shiftSessionId }, transaction }),
  ]);
  const totals = { STOP: 0, BREAK: 0, SETUP: 0 };
  for (const row of rows) totals[DOWNTIME_STATE[row.type]] = Number(row.sec);
  return { ng: ng || 0, totals };
}

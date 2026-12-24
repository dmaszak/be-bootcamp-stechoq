import { UniqueConstraintError } from 'sequelize';
import { sequelize, MachineStateLog, DowntimeLog, Abnormality, ProductionSetup } from '../../models/index.js';
import { RULES, lockOpenSession, eventTime, closeOpenDowntime, stateLabel, reportContext } from '../machineState.js';
import { AppError } from '../../utils/helpers.js';
import { publishState } from '../andon.service.js';

// Event `state` (P7): abnormality, break, dandori mulai/selesai.
//   { messageId, shiftSessionId, event, occurredAt, abnormalityId?, productionSetupId? }
//   → { state, since }   atau   { state, since, duplicate: true }
//
// Seluruh perubahan satu transaksi; baris sesi dan log yang sedang terbuka
// dikunci, sehingga dua event yang datang hampir bersamaan tidak sama-sama lolos.
//
// Setelah COMMIT, keadaan baru dikirim ke layar Andon (P9); ABNORMALITY_START
// juga menjadi alert:line untuk semua layar. Kiriman ulang tidak dikirim lagi.

const MASTERDATA = {
  abnormalityId: { model: Abnormality, label: 'abnormality' },
  productionSetupId: { model: ProductionSetup, label: 'dandori' },
};

/**
 * Kiriman ulang messageId yang sama dijawab sama seperti kiriman pertama.
 * Dicek SEBELUM validasi transisi: tanpa ini, event ganda terlihat seperti
 * transisi tidak sah (mesin sudah STOP, lalu ABNORMALITY_START datang lagi).
 */
export async function findDuplicate(msg, { transaction } = {}) {
  const seen = await MachineStateLog.findOne({ where: { messageId: msg.messageId }, transaction });
  return seen && { state: seen.state, since: seen.startedAt, duplicate: true };
}

async function assertMasterdata(field, id, transaction) {
  const { model, label } = MASTERDATA[field];
  const row = await model.findOne({ where: { id, isActive: true }, attributes: ['id'], transaction });
  if (!row) throw new AppError(404, 'NOT_FOUND', `Jenis ${label} tidak ditemukan atau nonaktif`);
}

export default async function handleState(machineId, msg) {
  const result = await saveState(machineId, msg);
  if (!result.duplicate) {
    publishState({ machineId, state: result.state, since: result.since, event: msg.event, abnormalityId: msg.abnormalityId });
  }
  return result;
}

async function saveState(machineId, msg) {
  try {
    return await sequelize.transaction(async (transaction) => {
      const session = await lockOpenSession(msg.shiftSessionId, transaction);
      // Kiriman ganda yang datang bersamaan: yang kedua menunggu kunci di atas
      const duplicate = await findDuplicate(msg, { transaction });
      if (duplicate) return duplicate;

      const rule = RULES[msg.event];
      const current = await MachineStateLog.findOne({
        where: { machineId, endedAt: null }, transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!rule || !current || current.shiftSessionId !== session.id || current.state !== rule.from) {
        const state = current?.state ?? 'IDLE';
        throw new AppError(409, 'INVALID_TRANSITION',
          `${rule?.label ?? msg.event} tidak bisa dilakukan saat mesin ${stateLabel(state)}`, { state, event: msg.event });
      }

      const at = eventTime(session, msg.occurredAt);
      // Kejadian sebelum keadaan berjalan dimulai tidak bisa disisipkan tanpa
      // menulis ulang riwayat: biasanya kiriman lama dari antrean tablet
      if (at < current.startedAt) {
        throw new AppError(422, 'LATE_EVENT',
          `Kejadian lebih awal dari keadaan ${stateLabel(current.state)} yang berjalan sejak ${current.startedAt.toISOString()}`);
      }
      if (rule.requires) await assertMasterdata(rule.requires, msg[rule.requires], transaction);

      await current.update({ endedAt: at }, { transaction });
      await MachineStateLog.create({
        machineId, shiftSessionId: session.id, state: rule.to, startedAt: at, messageId: msg.messageId,
      }, { transaction });

      if (rule.downtimeType) {
        await DowntimeLog.create({
          ...reportContext(session),
          machineId,
          shiftSessionId: session.id,
          type: rule.downtimeType,
          startedAt: at,
          abnormalityId: rule.requires === 'abnormalityId' ? msg.abnormalityId : null,
          productionSetupId: rule.requires === 'productionSetupId' ? msg.productionSetupId : null,
        }, { transaction });
      } else {
        await closeOpenDowntime({ machineId }, at, { transaction });
      }

      await session.update({ state: rule.to, stateSince: at }, { transaction });
      return { state: rule.to, since: at };
    });
  } catch (err) {
    // messageId yang sama lolos bersamaan dari dua proses: jawab sebagai ganda
    if (err instanceof UniqueConstraintError) {
      const duplicate = await findDuplicate(msg);
      if (duplicate) return duplicate;
    }
    throw err;
  }
}

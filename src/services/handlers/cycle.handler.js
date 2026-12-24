import { Op, UniqueConstraintError } from 'sequelize';
import { sequelize, ProductionCycle, MachineStateLog } from '../../models/index.js';
import { lockOpenSession, eventTime, stateLabel, reportContext } from '../machineState.js';
import { AppError } from '../../utils/helpers.js';
import { publishCycle } from '../andon.service.js';

// Event `shoot` (P7, menggantikan recordShoot P6).
//   { messageId, shiftSessionId, occurredAt } → { output }   atau   { output, duplicate: true }
//
//   - Idempoten terhadap messageId: kiriman ulang dijawab dengan output setelah
//     kiriman pertama tanpa menyimpan lagi, juga setelah sesi ditutup (agar
//     antrean Playground bisa dikosongkan).
//   - Shoot hanya diterima bila occurredAt jatuh di dalam segmen RUNNING sesi
//     itu. Segmennya disimpan di state_log_id, dan CT aktual dihitung saat
//     dibaca lewat view v_cycle_ct, bukan disimpan di sini.
//   - output disimpan di shift_sessions dan selalu sama dengan COUNT(*)
//     production_cycles sesi itu.
//   - Setelah COMMIT, Shoot baru dikirim ke layar Andon (P9) seketika:
//     output mutlak + CT aktual terakhir, tanpa menunggu cron. Kiriman ulang
//     tidak dikirim lagi. Pengiriman tidak ditunggu, jadi ack tidak melambat.

export async function findDuplicate(msg, { transaction } = {}) {
  const existing = await ProductionCycle.findOne({ where: { messageId: msg.messageId }, attributes: ['outputAfter'], transaction });
  return existing && { output: existing.outputAfter, duplicate: true };
}

export default async function handleCycle(machineId, msg) {
  const result = await saveCycle(machineId, msg);
  if (!result.duplicate) {
    publishCycle({ machineId, shiftSessionId: msg.shiftSessionId, output: result.output, occurredAt: msg.occurredAt });
  }
  return result;
}

async function saveCycle(machineId, msg) {
  try {
    return await sequelize.transaction(async (transaction) => {
      const session = await lockOpenSession(msg.shiftSessionId, transaction);
      const duplicate = await findDuplicate(msg, { transaction });
      if (duplicate) return duplicate;

      const at = eventTime(session, msg.occurredAt);
      const running = await MachineStateLog.findOne({
        where: {
          shiftSessionId: session.id,
          state: 'RUNNING',
          startedAt: { [Op.lte]: at },
          [Op.or]: [{ endedAt: null }, { endedAt: { [Op.gt]: at } }],
        },
        transaction,
      });
      if (!running) {
        throw new AppError(409, 'MACHINE_NOT_RUNNING', session.state === 'RUNNING'
          ? 'Waktu Shoot jatuh saat mesin tidak Produksi'
          : `Shoot tidak bisa dicatat saat mesin ${stateLabel(session.state)}`);
      }

      const output = session.output + 1;
      await ProductionCycle.create({
        ...reportContext(session),
        shiftSessionId: session.id, messageId: msg.messageId, occurredAt: at, outputAfter: output, stateLogId: running.id,
      }, { transaction });
      const last = session.lastCycleAt;
      await session.update({ output, lastCycleAt: last && last > at ? last : at }, { transaction });
      return { output };
    });
  } catch (err) {
    // messageId sama dipakai untuk sesi lain (atau balapan yang lolos): tetap
    // jawab sebagai kiriman ganda, bukan error server
    if (err instanceof UniqueConstraintError) {
      const duplicate = await findDuplicate(msg);
      if (duplicate) return duplicate;
    }
    throw err;
  }
}

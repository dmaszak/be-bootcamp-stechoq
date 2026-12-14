import * as userRepo from '../repositories/user.repository.js';
import * as permissionRepo from '../repositories/permission.repository.js';
import * as connectionRepo from '../repositories/connection.repository.js';
import * as shiftSessionService from '../services/shiftSession.service.js';
import * as schemas from '../services/handlers/schemas.js';
import handleCycle, { findDuplicate as findCycle } from '../services/handlers/cycle.handler.js';
import handleState, { findDuplicate as findState } from '../services/handlers/state.handler.js';
import { publishConnection } from '../services/andon.service.js';
import { AppError } from '../utils/helpers.js';
import { requirePermission } from './socketAuth.js';

/*
 * Namespace /production untuk Operator Playground (P6 join/shoot, P7 state).
 *
 *   klien → server                  ack sukses
 *   join  { shiftSessionId }        { ok: true, output, ng, state, since, totals }
 *   shoot { messageId,              { ok: true, output }  output = jumlah mutlak, bukan selisih
 *           shiftSessionId,
 *           occurredAt }
 *   state { messageId,              { ok: true, state, since }
 *           shiftSessionId, event,  event: ABNORMALITY_START|_END, BREAK_START|_END, SETUP_START|_END
 *           occurredAt,
 *           abnormalityId?, productionSetupId? }
 *
 *   kiriman ulang messageId yang sama dijawab seperti kiriman pertama + duplicate: true
 *
 *   ack gagal: { ok: false, error: { code, message, details? } }
 *     VALIDATION_ERROR, NOT_FOUND, SESSION_CLOSED, INVALID_TRANSITION,
 *     MACHINE_NOT_RUNNING, INVALID_TIME, LATE_EVENT, FORBIDDEN, INTERNAL_ERROR
 *
 * Penolakan (kode < 500) dicatat di ingest_errors agar QA bisa menelusurinya.
 *
 * Ack baru dikirim setelah transaksi selesai (COMMIT). Bila server mati
 * sebelum menyimpan, ack tidak pernah terkirim, dan Playground mengirim ulang
 * dengan messageId yang sama setelah tersambung. Tanpa broker, dua aturan ini
 * yang menjamin tidak ada event hilang atau ganda.
 *
 * Event satu mesin diproses berurutan lewat antrean (rantai promise), mesin
 * berbeda tetap paralel. Kuncinya shiftSessionId dari payload, karena satu
 * mesin hanya punya satu sesi terbuka: dengan begitu event masuk antrean
 * SEKETIKA saat tiba (sebelum await apa pun), sehingga urutan proses sama
 * dengan urutan datang. Kunci baris sesi di handler menjaga hal yang sama
 * bila BE berjalan di lebih dari satu proses.
 *
 * Room hilang saat koneksi putus, jadi Playground mengirim join setiap kali
 * tersambung. Saat socket terakhir di room `machine:<id>` putus, mesin
 * ditandai terputus di machine_connections.
 *
 * Layar Andon (P9): handler shoot dan state mengirim perubahan sendiri
 * setelah menyimpan; join dan disconnect di sini mengirim status koneksi.
 */

const handlers = {
  shoot: { handle: handleCycle, findDuplicate: findCycle },
  state: { handle: handleState, findDuplicate: findState },
};

const ok = (data = {}) => ({ ok: true, ...data });
const fail = ({ code, message, details }) => ({ ok: false, error: details ? { code, message, details } : { code, message } });

const queues = new Map(); // shiftSessionId → promise terakhir

/** Jalankan task setelah semua task dengan kunci yang sama sebelumnya selesai. */
export function enqueue(key, task) {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  queues.set(key, next);
  // Lepas dari Map bila tidak ada task baru, agar Map tidak tumbuh terus
  const cleanup = () => { if (queues.get(key) === next) queues.delete(key); };
  next.then(cleanup, cleanup);
  return next;
}

export default function setupProduction(io) {
  const nsp = io.of('/production');
  nsp.use(requirePermission('production:operate'));

  nsp.on('connection', (socket) => {
    const { sub: userId } = socket.data.user;
    socket.data.joinedMachines = new Set();

    /** Hasil handler → ack. Penolakan dicatat di ingest_errors. */
    async function toAck(event, payload, run, { log = true } = {}) {
      try {
        return ok(await run());
      } catch (err) {
        if (err instanceof AppError && err.statusCode < 500) {
          if (log) await connectionRepo.logIngestError(event, payload, err, userId);
          return fail(err);
        }
        console.error(`[production] ${event}`, err);
        return fail({ code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server' });
      }
    }

    // Mesin yang dipegang dibaca ulang di setiap join, sehingga perubahan
    // penugasan oleh admin berlaku saat Playground menyambung ulang
    const machineIds = async () => (socket.data.machineIds ??= await userRepo.findMachineIds(userId));

    socket.on('join', async (payload, ack) => {
      const result = await toAck('join', payload, async () => {
        const { shiftSessionId } = schemas.parse('join', payload);
        const owned = await permissionRepo.findForUser(userId);
        if (!owned?.has('production:operate')) throw new AppError(403, 'FORBIDDEN', 'Anda tidak berhak melakukan aksi ini');
        socket.data.machineIds = await userRepo.findMachineIds(userId);

        const session = await shiftSessionService.assertOpen(socket.data.machineIds, shiftSessionId);
        await socket.join([`session:${session.id}`, `machine:${session.machineId}`]);
        socket.data.joinedMachines.add(session.machineId);
        await connectionRepo.markConnected(session.machineId);
        publishConnection({ machineId: session.machineId, isConnected: true });
        return shiftSessionService.joinInfo(session);
      }, { log: false });
      if (typeof ack === 'function') ack(result);
    });

    for (const [event, { handle, findDuplicate }] of Object.entries(handlers)) {
      socket.on(event, async (payload, ack) => {
        // Tanpa ack, Playground tidak tahu event tersimpan atau tidak
        if (typeof ack !== 'function') return;
        ack(await toAck(event, payload, () => {
          const msg = schemas.parse(event, payload); // sinkron: 400 bila bentuk salah
          return enqueue(msg.shiftSessionId, async () => {
            // Kiriman ulang dijawab seperti kiriman pertama, juga setelah sesi
            // ditutup, agar antrean Playground bisa dikosongkan
            const duplicate = await findDuplicate(msg);
            if (duplicate) return duplicate;

            const session = await shiftSessionService.assertOpen(await machineIds(), msg.shiftSessionId);
            return handle(session.machineId, msg);
          });
        }));
      });
    }

    socket.on('disconnect', async () => {
      // Socket ini sudah keluar dari semua room. Mesin baru ditandai terputus
      // bila tidak ada socket lain (misalnya tablet kedua) di room mesinnya.
      for (const machineId of socket.data.joinedMachines) {
        try {
          const remaining = await nsp.in(`machine:${machineId}`).fetchSockets();
          if (remaining.length === 0) {
            await connectionRepo.markDisconnected(machineId);
            publishConnection({ machineId, isConnected: false });
          }
        } catch (err) {
          console.error('[production] disconnect', err);
        }
      }
    });
  });

  return nsp;
}

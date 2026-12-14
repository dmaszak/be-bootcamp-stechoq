import * as andonService from '../services/andon.service.js';
import { AppError } from '../utils/helpers.js';
import { andonRoom } from './hub.js';
import { requirePermission } from './socketAuth.js';

/*
 * Namespace /andon untuk layar Andon (P9): keadaan penuh lalu perubahan.
 * Izin baca saja, andon:read (peran Display, Supervisor, Admin).
 *
 *   klien → server   andon:subscribe 'MC-01'
 *                    ack sukses: keadaan penuh { ok: true, machine, workOrder, output, ... }
 *                    ack gagal:  { ok: false, error: { code, message } }
 *                                VALIDATION_ERROR, MACHINE_NOT_FOUND, INTERNAL_ERROR
 *
 *   server → klien   andon:change ke room andon:<kode mesin>, selalu NILAI MUTLAK
 *                    (output: 431, bukan output: +1):
 *     { type: 'cycle',      machineCode, output, lastCtSec, occurredAt, serverTime }  handler shoot
 *     { type: 'state',      machineCode, state, since, serverTime }                   handler state, start/finish shift
 *     { type: 'hourly',     machineCode, rows, downtimeSec, planning, serverTime }    cron 5 menit, input NG
 *     { type: 'connection', machineCode, isConnected, serverTime }                    join/disconnect Playground
 *
 *   server → semua   alert:line  { machineCode, machineName, abnormalityCode, abnormalityName, since, serverTime }
 *
 * Pengirimnya realtime/hub.js, dipanggil dari services/andon.service.js
 * (publish*) setelah data tersimpan.
 *
 * Satu layar melanggan satu mesin. Subscribe ke mesin lain mengeluarkan socket
 * dari room sebelumnya. Room hilang saat koneksi putus dan perubahan selama
 * putus tidak pernah terkirim; layar wajib subscribe ulang setiap kali
 * tersambung, dan keadaan penuh memperbaiki yang terlewat.
 */

const fail = ({ code, message }) => ({ ok: false, error: { code, message } });

export default function setupAndon(io) {
  const nsp = io.of('/andon');
  // Autentikasi handshake + izin, middleware yang sama dengan /production
  nsp.use(requirePermission('andon:read'));

  nsp.on('connection', (socket) => {
    socket.on('andon:subscribe', async (machineCode, ack) => {
      if (typeof ack !== 'function') return;
      try {
        const machine = await andonService.findMachine(machineCode);
        const target = andonRoom(machine.code);
        for (const room of socket.rooms) {
          if (room.startsWith('andon:') && room !== target) socket.leave(room);
        }
        // Masuk room SEBELUM keadaan penuh disusun: perubahan yang terjadi di
        // antaranya tetap sampai, dan keadaan penuh yang menyusul sudah memuatnya
        await socket.join(target);
        ack(await andonService.snapshot(machine));
      } catch (err) {
        if (err instanceof AppError && err.statusCode < 500) return ack(fail(err));
        console.error('[andon] subscribe', err);
        ack(fail({ code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server' }));
      }
    });
  });

  return nsp;
}

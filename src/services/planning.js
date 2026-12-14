// Grafik Planning layar Andon (panel 4.6), fungsi murni tanpa basis data.
// Rumus OEE ada di services/oee.calc.js; berkas ini hanya menyusun batang.
//
// Waktu masuk dan keluar dalam milidetik UTC. Pabrik berada di WIB (UTC+7,
// tanpa pergantian musim), jadi batas jam UTC selalu jatuh tepat di batas jam
// WIB; batas HARI tidak sama, karena itu tanggal produksi selalu dihitung di WIB.

export const HOUR_MS = 3_600_000;
const WIB_OFFSET_MS = 7 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Jeda Running tanpa Shoot lebih dari IDLE_GAP_FACTOR × CT rencana = idle.
 * Mengikuti draf kamus aturan; ganti bila tim pemateri menetapkan angka lain.
 */
export const IDLE_GAP_FACTOR = 2;

/** Keadaan mesin → jenis segmen grafik Planning (sama dengan ACTIVITY di FE). */
export const SEGMENT_KIND = { RUNNING: 'production', STOP: 'abnormality', BREAK: 'break', SETUP: 'setup', IDLE: 'idle' };

const toMs = (value) => (value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value));
const iso = (ms) => new Date(ms).toISOString();

/**
 * Tanggal dinding WIB ('yyyy-MM-dd') dan jam 'HH:mm' → milidetik UTC.
 *   wibToUtcMs('2026-12-14', '07:00') → Date.parse('2026-12-14T00:00:00Z')
 */
export function wibToUtcMs(date, time) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute) - WIB_OFFSET_MS;
}

/**
 * Rentang shift dalam UTC dari tanggal produksi dan jam shift (WIB).
 * Shift lintas tengah malam (22:00–06:00) berakhir keesokan harinya:
 *   shiftWindow('2026-12-14', { startTime: '22:00', endTime: '06:00' })
 *   → { start: 14 Des 15:00Z, end: 14 Des 23:00Z }
 */
export function shiftWindow(productionDate, { startTime, endTime }) {
  const start = wibToUtcMs(productionDate, startTime);
  let end = wibToUtcMs(productionDate, endTime);
  if (end <= start) end += DAY_MS;
  return { start, end };
}

/**
 * Segmen rencana satu baris grafik Planning: dandori di awal, lalu produksi
 * selama qty × CT. Produksi yang melewati teiji berarti rencana lembur.
 * Break terjadwal belum punya jam mulai di masterdata shift, jadi tidak digambar.
 */
export function planSegments(row, { start, dandoriMin = 0, qty, ctSec }) {
  const segments = [];
  const productionStart = start + dandoriMin * 60_000;
  if (dandoriMin > 0) segments.push({ row, start: iso(start), end: iso(productionStart), kind: 'setup' });
  if (qty > 0 && ctSec > 0) {
    segments.push({ row, start: iso(productionStart), end: iso(productionStart + qty * ctSec * 1000), kind: 'production' });
  }
  return segments;
}

/**
 * Satu segmen RUNNING dipecah menjadi produksi dan idle. Idle = jeda tanpa
 * Shoot lebih dari IDLE_GAP_FACTOR × CT rencana, termasuk jeda dari awal
 * segmen ke Shoot pertama dan dari Shoot terakhir ke akhir segmen (atau
 * sekarang). Seluruh jeda itu digambar idle.
 *   shots  waktu Shoot (ms) di segmen ini, urut naik
 *   end    akhir segmen (ms), atau null bila masih berjalan sampai `now`
 */
export function splitRunning(start, end, shots, { ctSec, now }) {
  const limit = ctSec > 0 ? IDLE_GAP_FACTOR * ctSec * 1000 : Infinity;
  const parts = [];
  const push = (kind, from, to) => {
    if (to === null) parts.push({ start: iso(from), kind });
    else if (to > from) parts.push({ start: iso(from), end: iso(to), kind });
  };

  let from = start; // awal produksi yang sedang disusun
  let previous = start; // Shoot terakhir (atau awal segmen)
  for (const shot of shots) {
    if (shot - previous > limit) {
      push('production', from, previous);
      push('idle', previous, shot);
      from = shot;
    }
    previous = shot;
  }
  const stop = end ?? now;
  if (stop - previous > limit) {
    push('production', from, previous);
    push('idle', previous, end);
  } else {
    push('production', from, end);
  }
  return parts;
}

/**
 * Segmen realisasi dari log keadaan sesi. Keadaan yang masih berjalan tidak
 * punya `end`; FE menggambarnya sampai waktu sekarang. Sesi yang mulai setelah
 * jam shift dimulai mendapat segmen idle di depannya.
 *   stateLogs  [{ id, state, startedAt, endedAt }] urut waktu
 *   shots      Map(stateLogId → [waktu Shoot ms, urut naik])
 */
export function actualSegments(stateLogs, { idleFrom = null, shots = new Map(), ctSec = 0, now = Date.now() } = {}) {
  const segments = [];
  const first = stateLogs[0];
  if (first && idleFrom !== null && idleFrom < toMs(first.startedAt)) {
    segments.push({ row: 'actual', start: iso(idleFrom), end: iso(toMs(first.startedAt)), kind: 'idle' });
  }
  for (const log of stateLogs) {
    const start = toMs(log.startedAt);
    const end = log.endedAt ? toMs(log.endedAt) : null;
    if (log.state === 'RUNNING') {
      const parts = splitRunning(start, end, shots.get(String(log.id)) ?? [], { ctSec, now });
      segments.push(...parts.map((part) => ({ row: 'actual', ...part })));
    } else {
      segments.push({
        row: 'actual', start: iso(start), ...(end === null ? {} : { end: iso(end) }), kind: SEGMENT_KIND[log.state] ?? 'idle',
      });
    }
  }
  return segments;
}

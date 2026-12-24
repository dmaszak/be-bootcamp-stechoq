import { z } from 'zod';
import { isCalendarDate } from '../validators/index.js';
import { AppError, zodDetails } from '../utils/helpers.js';

// Filter bersama semua laporan (P10). Satu schema, satu tempat validasi:
//   from, to     YYYY-MM-DD tanggal produksi (WIB), wajib, from ≤ to, maksimal 92 hari
//   machineIds   "1,2" → [1, 2]; kosong = semua mesin
//   shiftIds     idem shift
//   itemIds      idem part
//   groupBy      day | shift (default day), hanya dipakai laporan produktivitas
//
// Hasilnya disimpan di req.reportFilter dan diteruskan apa adanya ke
// report.where.build(); service tidak membaca req.query sendiri.
// Gagal → 400 INVALID_FILTER, details berisi isu Zod (FE menandai field-nya).

export const MAX_RANGE_DAYS = 92;
const DAY_MS = 86_400_000;

const date = (label) => z.string({ error: `${label} wajib diisi` })
  .refine(isCalendarDate, `${label} harus tanggal YYYY-MM-DD yang valid`);

/** "1,2,,3" → [1, 2, 3]; kosong/tidak dikirim → undefined (tanpa filter). */
const idList = (label) => z.string().optional().transform((value, ctx) => {
  const parts = (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  const ids = parts.map(Number);
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    ctx.addIssue({ code: 'custom', message: `${label} harus daftar id angka dipisah koma` });
    return z.NEVER;
  }
  return [...new Set(ids)];
});

export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export const reportFilterSchema = z.object({
  from: date('Tanggal awal'),
  to: date('Tanggal akhir'),
  machineIds: idList('machineIds'),
  shiftIds: idList('shiftIds'),
  itemIds: idList('itemIds'),
  groupBy: z.enum(['day', 'shift'], { error: 'groupBy harus day atau shift' }).default('day'),
}).superRefine((filter, ctx) => {
  // Tanggal yang tidak valid sudah punya isu sendiri
  if (!isCalendarDate(filter.from) || !isCalendarDate(filter.to)) return;
  const days = daysBetween(filter.from, filter.to);
  if (days < 0) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'Tanggal akhir tidak boleh sebelum tanggal awal' });
  } else if (days + 1 > MAX_RANGE_DAYS) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: `Rentang laporan maksimal ${MAX_RANGE_DAYS} hari` });
  }
});

export function parseReportFilter(query) {
  // Hanya kunci filter yang diambil: page, limit, date, dan sebagainya milik endpoint
  const { from, to, machineIds, shiftIds, itemIds, groupBy } = query ?? {};
  // ?machineIds=1&machineIds=2 juga diterima (Express membacanya sebagai array)
  const list = (value) => (Array.isArray(value) ? value.join(',') : value);
  const result = reportFilterSchema.safeParse({
    from, to, machineIds: list(machineIds), shiftIds: list(shiftIds), itemIds: list(itemIds), groupBy,
  });
  if (!result.success) {
    throw new AppError(400, 'INVALID_FILTER', 'Filter laporan tidak valid', zodDetails(result.error));
  }
  return result.data;
}

export default function reportFilter(req, res, next) {
  try {
    req.reportFilter = parseReportFilter(req.query);
    next();
  } catch (err) {
    next(err);
  }
}

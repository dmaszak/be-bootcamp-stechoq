// Satu-satunya tempat filter laporan (P10) diubah menjadi SQL.
//
// Semua tabel fakta punya kolom konteks yang sama (production_date,
// machine_id, shift_id, item_id; lihat migrasi 20261221000001), jadi satu
// fungsi cukup untuk oee_shift, production_cycles, downtime_logs, dan
// defect_logs. Nilai SELALU lewat replacements, tidak pernah disambung ke
// string SQL; array menjadi IN (…) oleh Sequelize.
//
//   const { where, replacements } = build(filter, 'o');
//   sequelize.query(`SELECT … FROM oee_shift o WHERE ${where}`, { replacements })
//
// Kalau dua halaman memakai build() yang sama dengan filter yang sama,
// angkanya pasti dihitung dari baris yang sama.

const COLUMNS = { machineIds: 'machine_id', shiftIds: 'shift_id', itemIds: 'item_id' };

/**
 * @param {object} filter   hasil reportFilter (+ narrow() untuk drill-down)
 * @param {string} alias    alias tabel fakta di query
 * @returns {{ where: string, replacements: object }}
 */
export function build(filter, alias) {
  const column = (name) => `${alias}.${name}`;
  if (filter.none) return { where: 'FALSE', replacements: {} };

  const clauses = [`${column('production_date')} BETWEEN :from AND :to`];
  const replacements = { from: filter.from, to: filter.to };
  for (const [key, name] of Object.entries(COLUMNS)) {
    if (filter[key]?.length) {
      clauses.push(`${column(name)} IN (:${key})`);
      replacements[key] = filter[key];
    }
  }
  return { where: clauses.join(' AND '), replacements };
}

/**
 * Drill-down: persempit filter dengan batang/titik yang diklik
 * (date, shiftId, machineId). Hasilnya irisan, bukan pengganti: tanggal di
 * luar rentang atau mesin di luar daftar filter = tidak ada baris.
 */
export function narrow(filter, { date, shiftId, machineId } = {}) {
  const next = { ...filter };
  if (date) {
    if (date < filter.from || date > filter.to) return { ...next, none: true };
    next.from = date;
    next.to = date;
  }
  for (const [key, value] of [['shiftIds', shiftId], ['machineIds', machineId]]) {
    if (value === undefined) continue;
    if (filter[key]?.length && !filter[key].includes(value)) return { ...next, none: true };
    next[key] = [value];
  }
  return next;
}

/** Periode sebelumnya dengan panjang sama: 8–14 Des → 1–7 Des (pembanding delta KPI). */
export function previousPeriod(filter) {
  const DAY_MS = 86_400_000;
  const from = Date.parse(`${filter.from}T00:00:00Z`);
  const days = Math.round((Date.parse(`${filter.to}T00:00:00Z`) - from) / DAY_MS) + 1;
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { ...filter, from: iso(from - days * DAY_MS), to: iso(from - DAY_MS) };
}

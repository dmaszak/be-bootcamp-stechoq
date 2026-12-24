import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { QueryTypes } from 'sequelize';
import app from '../src/app.js';
import { sequelize, DefectLog, ShiftSession } from '../src/models/index.js';
import { computeOee, round4 } from '../src/services/oee.calc.js';
import { build, narrow, previousPeriod } from '../src/repositories/report.where.js';
import { generateReportData } from '../scripts/lib/dataLaporan.js';

// Kasus uji P10 (modul "P10 · Laporan & drill-down"):
//   1. filter bersama: validasi dan pembangun WHERE
//   2. setiap laporan dengan data tiruan 3 hari (Agustus 2027, MC-01 dan
//      MC-02, Pagi dan Malam), dibandingkan dengan query langsung ke basis data
//   3. drill-down: total di meta = angka batang yang diklik
//   4. breakdown OEE: tersimpan = dihitung ulang; berubah setelah dikunci → consistent false

const api = request(app);
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const login = async (email) => (await api.post('/api/v1/auth/login').send({ email, password: 'password123' })).body.data.accessToken;
const sql = (query, replacements) => sequelize.query(query, { replacements, type: QueryTypes.SELECT });

const FROM = '2027-08-02';
const TO = '2027-08-04';
const RANGE = { from: FROM, to: TO };

let supervisor;
const get = (path, query = {}) => api.get(`/api/v1/reports${path}`).query(query).set(bearer(supervisor));

beforeAll(async () => {
  await generateReportData({ from: FROM, days: 3, machines: ['MC-01', 'MC-02'], shifts: ['Pagi', 'Malam'], prefix: 'T10', seed: 7 });
  supervisor = await login('supervisor@contoh.id');
}, 60_000);

// ---------------------------------------------------------------------------
// 1. Filter bersama
// ---------------------------------------------------------------------------

describe('filter laporan', () => {
  it('from setelah to → 400 INVALID_FILTER', async () => {
    const res = await get('/productivity', { from: '2027-08-04', to: '2027-08-02' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_FILTER');
    expect(res.body.error.details[0].path).toEqual(['to']);
  });

  it('rentang 120 hari → 400 INVALID_FILTER', async () => {
    const res = await get('/oee', { from: '2027-01-01', to: '2027-04-30' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_FILTER');
  });

  it('tanggal wajib, tanggal kalender, id angka, groupBy day|shift', async () => {
    for (const query of [
      { to: TO },
      { from: '2027-02-30', to: '2027-03-01' },
      { ...RANGE, machineIds: '1,x' },
      { ...RANGE, groupBy: 'week' },
    ]) {
      const res = await get('/productivity', query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_FILTER');
    }
  });

  it('butuh login dan izin analytics:read', async () => {
    expect((await api.get('/api/v1/reports/oee').query(RANGE)).status).toBe(401);
    const operator = await login('operator@contoh.id');
    expect((await api.get('/api/v1/reports/oee').query(RANGE).set(bearer(operator))).status).toBe(403);
  });

  it('build(): nilai lewat replacements, array menjadi IN', () => {
    const { where, replacements } = build({ ...RANGE, machineIds: [1, 2], shiftIds: undefined }, 'o');
    expect(where).toBe('o.production_date BETWEEN :from AND :to AND o.machine_id IN (:machineIds)');
    expect(replacements).toEqual({ ...RANGE, machineIds: [1, 2] });
  });

  it('narrow(): irisan dengan filter, bukan pengganti', () => {
    expect(narrow({ ...RANGE }, { date: '2027-08-03' })).toMatchObject({ from: '2027-08-03', to: '2027-08-03' });
    expect(narrow({ ...RANGE }, { date: '2027-09-01' }).none).toBe(true);
    expect(narrow({ ...RANGE, machineIds: [1] }, { machineId: 2 }).none).toBe(true);
    expect(narrow({ ...RANGE, machineIds: [1, 2] }, { machineId: 2 }).machineIds).toEqual([2]);
    expect(build({ none: true }, 'o').where).toBe('FALSE');
  });

  it('previousPeriod(): periode sebelumnya dengan panjang sama', () => {
    expect(previousPeriod({ from: '2027-08-08', to: '2027-08-14' })).toMatchObject({ from: '2027-08-01', to: '2027-08-07' });
    expect(previousPeriod({ from: '2027-03-01', to: '2027-03-01' })).toMatchObject({ from: '2027-02-28', to: '2027-02-28' });
  });
});

// ---------------------------------------------------------------------------
// 2–3. Laporan dan drill-down
// ---------------------------------------------------------------------------

describe('konteks laporan di tabel fakta', () => {
  it('production_date semua tabel = tanggal mulai sesi dalam WIB (shift Malam ikut tanggal mulainya)', async () => {
    const [row] = await sql(`
      SELECT COUNT(*) FILTER (WHERE ss.production_date <> (ss.started_at AT TIME ZONE 'Asia/Jakarta')::date) AS sessions,
             COUNT(*) FILTER (WHERE o.production_date <> ss.production_date OR o.item_id <> ss.item_id) AS oee,
             (SELECT COUNT(*) FROM production_cycles c JOIN shift_sessions s ON s.id = c.shift_session_id
               WHERE c.production_date <> s.production_date OR c.machine_id <> s.machine_id) AS cycles
      FROM shift_sessions ss JOIN oee_shift o ON o.shift_session_id = ss.id`);
    expect(row).toEqual({ sessions: '0', oee: '0', cycles: '0' });
  });
});

describe('produktivitas', () => {
  it('per hari: actual, rencana, NG sama dengan oee_shift; ringkasan = jumlah seri', async () => {
    const res = await get('/productivity', RANGE);
    expect(res.status).toBe(200);
    expect(res.body.meta.filter).toMatchObject({ ...RANGE, groupBy: 'day' });
    const { summary, series } = res.body.data;
    expect(series.map((row) => row.period)).toEqual(['2027-08-02', '2027-08-03', '2027-08-04']);

    const [db] = await sql(`SELECT SUM(actual) AS actual, SUM(plan_qty) AS plan, SUM(ng) AS ng
      FROM oee_shift WHERE production_date BETWEEN :from AND :to`, RANGE);
    expect(summary.totalActual).toBe(Number(db.actual));
    expect(summary.totalPlan).toBe(Number(db.plan));
    expect(summary.totalNg).toBe(Number(db.ng));
    expect(summary.totalActual).toBe(series.reduce((sum, row) => sum + row.actual, 0));
    expect(summary.achievement).toBe(round4(summary.totalActual / summary.totalPlan));
  });

  it('filter satu mesin hanya berisi mesin itu; dua mesin = jumlah keduanya', async () => {
    const total = async (machineIds) => (await get('/productivity', { ...RANGE, machineIds })).body.data.summary.totalActual;
    const [mc1, mc2, both] = [await total('1'), await total('2'), await total('1,2')];
    const [db] = await sql('SELECT SUM(actual) AS actual FROM oee_shift WHERE machine_id = 1 AND production_date BETWEEN :from AND :to', RANGE);
    expect(mc1).toBe(Number(db.actual));
    expect(mc1).toBeGreaterThan(0);
    expect(mc2).toBeGreaterThan(0);
    expect(both).toBe(mc1 + mc2);
  });

  it('filter part: MC-01 berganti part per hari', async () => {
    const res = await get('/productivity', { ...RANGE, itemIds: '2', machineIds: '1' });
    // Hari ke-2 (indeks 1) MC-01 memakai part kedua (P-002)
    expect(res.body.data.series.map((row) => row.productionDate)).toEqual(['2027-08-03']);
  });

  it('per shift: satu baris per tanggal + shift', async () => {
    const res = await get('/productivity', { ...RANGE, groupBy: 'shift' });
    const { series } = res.body.data;
    expect(series).toHaveLength(6);
    expect(series[0]).toMatchObject({ period: '2027-08-02 · Pagi', shiftName: 'Pagi', shiftId: 1 });
    expect(series[1].period).toBe('2027-08-02 · Malam');
  });

  it('drill-down Shoot: total = actual batang, CT aktual terisi, berhalaman', async () => {
    const bar = (await get('/productivity', { ...RANGE, machineIds: '2', groupBy: 'shift' })).body.data.series[1];
    const res = await get('/productivity/cycles', {
      ...RANGE, machineIds: '2', date: bar.productionDate, shiftId: bar.shiftId, limit: 50, page: 2,
    });
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 2, limit: 50, total: bar.actual, ngQty: bar.ng });
    expect(res.body.data).toHaveLength(50);
    expect(res.body.data[0]).toMatchObject({ machineCode: 'MC-02', shiftName: bar.shiftName, productionDate: bar.productionDate });
    // CT dari LAG di dalam segmen RUNNING: tidak pernah di bawah 0, Shoot halaman 2 tetap punya CT
    expect(res.body.data.every((row) => row.ctActualSec === null || row.ctActualSec > 0)).toBe(true);
    expect(res.body.data[0].ctActualSec).not.toBeNull();
  });

  it('drill-down di luar filter → kosong, bukan diabaikan', async () => {
    const res = await get('/productivity/cycles', { ...RANGE, machineIds: '1', machineId: 2 });
    expect(res.body.meta.total).toBe(0);
    expect(res.body.data).toEqual([]);
    expect((await get('/productivity/cycles', { ...RANGE, date: '2027-08-31' })).body.meta.total).toBe(0);
    expect((await get('/productivity/cycles', { ...RANGE, date: '31-08-2027' })).status).toBe(400);
  });
});

describe('Pareto NG', () => {
  it('urut qty terbesar, kumulatif terakhir 100.0', async () => {
    const res = await get('/defects', RANGE);
    const { summary, series } = res.body.data;
    expect(series.length).toBeGreaterThan(1);
    expect(series.at(-1).cumulativePct).toBe(100);
    for (let i = 1; i < series.length; i += 1) {
      expect(series[i].qty).toBeLessThanOrEqual(series[i - 1].qty);
      expect(series[i].cumulativePct).toBeGreaterThanOrEqual(series[i - 1].cumulativePct);
    }
    expect(summary.totalNg).toBe(series.reduce((sum, row) => sum + row.qty, 0));
    // Total NG Pareto = total NG produktivitas (sumber sama: shift terkunci)
    expect(summary.totalNg).toBe((await get('/productivity', RANGE)).body.data.summary.totalNg);
  });

  it('drill-down: totalQty = qty batang', async () => {
    const bar = (await get('/defects', RANGE)).body.data.series[0];
    const res = await get(`/defects/${bar.defectId}/logs`, { ...RANGE, limit: 5 });
    expect(res.status).toBe(200);
    expect(res.body.meta.totalQty).toBe(bar.qty);
    expect(res.body.data.length).toBeLessThanOrEqual(5);
    expect(res.body.data[0]).toHaveProperty('workOrderNumber');
    expect((await get('/defects/abc/logs', RANGE)).status).toBe(400);
  });
});

describe('downtime', () => {
  it('menit grafik per tanggal = totalMin drill-down, untuk ketiga jenis', async () => {
    const res = await get('/downtime', RANGE);
    const { summary, series } = res.body.data;
    expect(series).toHaveLength(3);
    const day = series[1];
    for (const [type, key] of [['ABNORMALITY', 'unplannedMin'], ['SETUP', 'plannedMin'], ['BREAK', 'breakMin']]) {
      const drill = await get('/downtime/events', { ...RANGE, type, date: day.productionDate, limit: 100 });
      expect(drill.status).toBe(200);
      expect(drill.body.meta.totalMin, type).toBe(day[key]);
      expect(drill.body.data.every((row) => row.type === type)).toBe(true);
    }
    expect(summary.downtimeMin).toBeCloseTo(summary.unplannedMin + summary.plannedMin, 2);
  });

  it('dandori punya target dari waktu standar; type wajib', async () => {
    const res = await get('/downtime/events', { ...RANGE, type: 'SETUP' });
    const row = res.body.data[0];
    expect(row.targetSec).toBeGreaterThan(0);
    expect(row.overTargetSec).toBe(Math.max(row.durationSec - row.targetSec, 0));
    const abnormality = (await get('/downtime/events', { ...RANGE, type: 'ABNORMALITY' })).body.data[0];
    expect(abnormality).toMatchObject({ targetSec: null, overTargetSec: null });
    expect((await get('/downtime/events', RANGE)).status).toBe(400);
  });
});

describe('OEE', () => {
  it('KPI periode = computeOee atas jumlah komponen oee_shift (hitung manual)', async () => {
    const res = await get('/oee', { ...RANGE, machineIds: '1' });
    const { summary, series, machines } = res.body.data;
    const [db] = await sql(`
      SELECT SUM(shift_sec) AS shift_sec, SUM(scheduled_break_sec) AS sb, SUM(actual_break_sec) AS ab,
             SUM(abnormality_sec) AS abn, SUM(setup_sec) AS setup, SUM(actual) AS actual, SUM(ng) AS ng,
             SUM(plan_qty) AS plan, SUM(planned_ct_sec * actual) / SUM(actual) AS ct, COUNT(*) AS n
      FROM oee_shift WHERE machine_id = 1 AND production_date BETWEEN :from AND :to`, RANGE);
    const manual = computeOee({
      shiftSec: +db.shift_sec, scheduledBreakSec: +db.sb, actualBreakSec: +db.ab, abnormalitySec: +db.abn,
      setupSec: +db.setup, plannedCtSec: +db.ct, actual: +db.actual, ng: +db.ng, planQty: +db.plan,
    });
    expect(summary.oee).toBe(round4(manual.oee));
    expect(summary.availability).toBe(round4(manual.availability));
    expect(summary.performance).toBe(round4(manual.performance));
    expect(summary.quality).toBe(round4(manual.quality));
    // OEE = A × P × Q dari komponennya (selisih pembulatan saja)
    expect(summary.oee).toBeCloseTo(summary.availability * summary.performance * summary.quality, 3);
    expect(summary.shiftCount).toBe(Number(db.n));
    // Periode sebelumnya (30 Jul–1 Agu) kosong: tidak ada pembanding
    expect(summary.previous).toEqual({ from: '2027-07-30', to: '2027-08-01' });
    expect(summary.oeeDelta).toBeNull();
    expect(summary.target).toBe(0.85);
    expect(series).toHaveLength(3);
    expect(series[0].deltaOee).toBeNull();
    expect(series[1].deltaOee).toBe(round4(series[1].oee - series[0].oee));
    expect(machines).toHaveLength(1);
  });

  it('delta terhadap periode sebelumnya bila ada datanya; mesin terendah peringkat 1', async () => {
    const res = await get('/oee', { from: '2027-08-04', to: '2027-08-04' });
    const { summary, machines } = res.body.data;
    const before = (await get('/oee', { from: '2027-08-03', to: '2027-08-03' })).body.data.summary;
    expect(summary.oeeDelta).toBe(round4(summary.oee - before.oee));
    expect(machines).toHaveLength(2);
    expect(machines[0].rank).toBe(1);
    expect(machines[0].oee).toBeLessThanOrEqual(machines[1].oee);
  });

  it('daftar shift terkunci → breakdown: tersimpan = dihitung ulang', async () => {
    const list = await get('/oee/sessions', { ...RANGE, date: '2027-08-03', machineId: 1 });
    expect(list.body.meta.total).toBe(2);
    const shift = list.body.data[0];
    const res = await api.get(`/api/v1/reports/oee/sessions/${shift.sessionId}/breakdown`).set(bearer(supervisor));
    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.consistent).toBe(true);
    expect(data.stored.oee).toBe(shift.oee);
    expect(data.recomputed).toEqual(data.stored);
    expect(data.components.actual).toBe(shift.actual);
    expect(data.events.downtime.some((row) => row.type === 'SETUP')).toBe(true);
    expect(data.events.defects.reduce((sum, row) => sum + row.qty, 0)).toBe(shift.ng);
  });

  it('breakdown: sesi belum dikunci / tidak ada → 404', async () => {
    const res = await api.get('/api/v1/reports/oee/sessions/999999/breakdown').set(bearer(supervisor));
    expect(res.status).toBe(404);
  });

  it('NG ditambahkan setelah shift dikunci → consistent false', async () => {
    const shift = (await get('/oee/sessions', { ...RANGE, date: '2027-08-04', machineId: 2 })).body.data[0];
    const session = await ShiftSession.findByPk(shift.sessionId);
    await DefectLog.create({
      shiftSessionId: session.id, machineId: session.machineId, productionDate: session.productionDate,
      shiftId: session.shiftId, itemId: session.itemId, defectId: 1, qty: 50, occurredAt: session.finishedAt,
    });
    const res = await api.get(`/api/v1/reports/oee/sessions/${shift.sessionId}/breakdown`).set(bearer(supervisor));
    expect(res.body.data.consistent).toBe(false);
    expect(res.body.data.recomputed.quality).toBeLessThan(res.body.data.stored.quality);
  });
});

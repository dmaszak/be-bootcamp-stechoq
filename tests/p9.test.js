import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { io as connectSocket } from 'socket.io-client';
import app from '../src/app.js';
import { attachRealtime } from '../src/realtime/index.js';
import {
  sequelize, WorkOrder, ShiftSession, ProductionCycle, DowntimeLog, DefectLog, OeeHourly, OeeShift, OeeDaily,
} from '../src/models/index.js';
import { computeOee } from '../src/services/oee.calc.js';
import * as oeeRepo from '../src/repositories/oee.repository.js';
import * as oeeService from '../src/services/oee.service.js';
import { aggregateOnce } from '../src/workers/aggregator.js';
import { HOUR_MS, shiftWindow, planSegments, actualSegments, splitRunning } from '../src/services/planning.js';

// Kasus uji P9 (modul "P9 · Layanan OEE & Kanal Realtime"):
//   1. computeOee dengan contoh hitung bagian 1
//   2. query per jam (sql/hourly.sql), penguncian KPI, OEE harian, pada data
//      yang disisipkan langsung ke basis data (MC-03, Juni 2027)
//   3. namespace /andon: keadaan penuh lalu perubahan (MC-02, Mei 2027)

const api = request(app);
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const login = async (email) => (await api.post('/api/v1/auth/login').send({ email, password: 'password123' })).body.data.accessToken;
const ms = (value) => Date.parse(value);
const MIN = 60_000;

// ---------------------------------------------------------------------------
// 1. Fungsi OEE murni
// ---------------------------------------------------------------------------

describe('computeOee', () => {
  const base = {
    shiftSec: 480 * 60, scheduledBreakSec: 60 * 60, actualBreakSec: 60 * 60,
    abnormalitySec: 30 * 60, setupSec: 20 * 60, plannedCtSec: 30, actual: 650, ng: 13, planQty: 800,
  };

  it('sesuai contoh hitung', () => {
    const r = computeOee(base);
    expect(r.availableSec).toBe(420 * 60);
    expect(r.operatingSec).toBe(22_200);
    expect(r.availability).toBeCloseTo(0.881, 3);
    expect(r.performance).toBeCloseTo(0.878, 3);
    expect(r.quality).toBeCloseTo(0.98, 3);
    expect(r.oee).toBeCloseTo(0.758, 3);
    expect(r.efficiency).toBeCloseTo(0.8125, 4);
    expect(r.insufficientData).toBe(false);
  });

  it('kelebihan break 10 menit menjadi downtime', () => {
    expect(computeOee({ ...base, actualBreakSec: 70 * 60 }).downtimeSec).toBe(60 * 60);
  });

  it('actual nol tidak menghasilkan error', () => {
    const r = computeOee({ ...base, actual: 0, ng: 0 });
    expect(r.quality).toBe(0);
    expect(r.oee).toBe(0);
    expect(r.insufficientData).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Grafik Planning (fungsi murni)
// ---------------------------------------------------------------------------

describe('grafik Planning', () => {
  const start = ms('2026-12-14T00:00:00Z');

  it('shift malam 22:00–06:00 WIB berakhir keesokan harinya', () => {
    const { start: from, end } = shiftWindow('2026-12-14', { startTime: '22:00', endTime: '06:00' });
    expect(new Date(from).toISOString()).toBe('2026-12-14T15:00:00.000Z');
    expect(new Date(end).toISOString()).toBe('2026-12-14T23:00:00.000Z');
    expect((end - from) / HOUR_MS).toBe(8);
  });

  it('rencana: dandori di awal, lalu produksi selama qty × CT', () => {
    expect(planSegments('daily', { start, dandoriMin: 30, qty: 900, ctSec: 30 })).toEqual([
      { row: 'daily', start: '2026-12-14T00:00:00.000Z', end: '2026-12-14T00:30:00.000Z', kind: 'setup' },
      { row: 'daily', start: '2026-12-14T00:30:00.000Z', end: '2026-12-14T08:00:00.000Z', kind: 'production' },
    ]);
  });

  it('jeda Running tanpa Shoot lebih dari 2 × CT digambar idle', () => {
    // CT 30 s → batas 60 s. Shoot tiap 30 s, lalu jeda 5 menit, lalu lanjut
    const shots = [30, 60, 90, 390, 420].map((s) => start + s * 1000);
    expect(splitRunning(start, start + 450_000, shots, { ctSec: 30, now: start + HOUR_MS })).toEqual([
      { start: '2026-12-14T00:00:00.000Z', end: '2026-12-14T00:01:30.000Z', kind: 'production' },
      { start: '2026-12-14T00:01:30.000Z', end: '2026-12-14T00:06:30.000Z', kind: 'idle' },
      { start: '2026-12-14T00:06:30.000Z', end: '2026-12-14T00:07:30.000Z', kind: 'production' },
    ]);
  });

  it('jeda 2 × CT tepat masih produksi; segmen berjalan tanpa Shoot lama menjadi idle tanpa end', () => {
    expect(splitRunning(start, null, [start + 60_000], { ctSec: 30, now: start + 120_000 }))
      .toEqual([{ start: '2026-12-14T00:00:00.000Z', kind: 'production' }]);
    expect(splitRunning(start, null, [start + 30_000], { ctSec: 30, now: start + 10 * MIN })).toEqual([
      { start: '2026-12-14T00:00:00.000Z', end: '2026-12-14T00:00:30.000Z', kind: 'production' },
      { start: '2026-12-14T00:00:30.000Z', kind: 'idle' },
    ]);
  });

  it('realisasi: keadaan berjalan tanpa end, sesi terlambat diberi segmen idle', () => {
    const segments = actualSegments([
      { id: '1', state: 'RUNNING', startedAt: '2026-12-14T00:10:00Z', endedAt: '2026-12-14T00:12:00Z' },
      { id: '2', state: 'STOP', startedAt: '2026-12-14T00:12:00Z', endedAt: null },
    ], {
      idleFrom: start,
      shots: new Map([['1', [ms('2026-12-14T00:10:30Z'), ms('2026-12-14T00:11:00Z'), ms('2026-12-14T00:11:30Z')]]]),
      ctSec: 30,
      now: ms('2026-12-14T00:20:00Z'),
    });
    expect(segments.map((s) => s.kind)).toEqual(['idle', 'production', 'abnormality']);
    expect(segments[2]).not.toHaveProperty('end');
  });
});

// ---------------------------------------------------------------------------
// 2. Query per jam, penguncian, OEE harian (basis data)
// ---------------------------------------------------------------------------

describe('layanan OEE dengan dataset contoh', () => {
  // Shift Pagi (id 1): 06:00–14:00 WIB = 480 menit, break 60 menit. Sama dengan contoh hitung.
  const wib = (time, date = '2027-06-01') => new Date(`${date}T${time}:00+07:00`);
  let pagi;
  let malam;

  async function insertSession({ number, shiftId, from, to, planQty = 800 }) {
    const workOrder = await WorkOrder.create({
      number, productionDate: '2027-06-01', shiftId, machineId: 3, itemId: 1, planQty, plannedCtSec: 30, status: 'FINISHED',
    });
    return ShiftSession.create({
      workOrderId: workOrder.id, machineId: 3, startedAt: from, finishedAt: to, state: 'IDLE', stateSince: to, output: 0,
      productionDate: '2027-06-01', shiftId, itemId: 1,
    });
  }

  beforeAll(async () => {
    pagi = await insertSession({ number: 'PROD-20270601-9001', shiftId: 1, from: wib('06:00'), to: wib('14:00') });
    // Konteks laporan P10, disalin dari sesi seperti yang dilakukan handler
    const context = { machineId: 3, productionDate: '2027-06-01', shiftId: 1, itemId: 1 };
    const downtime = (type, from, to, extra = {}) => ({
      ...context, shiftSessionId: pagi.id, type, startedAt: wib(from), endedAt: wib(to), durationSec: (wib(to) - wib(from)) / 1000, ...extra,
    });
    await DowntimeLog.bulkCreate([
      downtime('SETUP', '06:00', '06:20', { productionSetupId: 1 }), // 20 menit
      downtime('ABNORMALITY', '09:50', '10:20', { abnormalityId: 1 }), // 30 menit, melintasi jam 10
      downtime('BREAK', '11:00', '12:00'), // 60 menit
    ]);

    // 650 Shoot dengan jeda 30 detik, di luar dandori, abnormality, dan break
    const perHour = [['06:20', 80], ['07:00', 100], ['08:00', 100], ['09:00', 80], ['10:20', 80], ['12:00', 110], ['13:00', 100]];
    const cycles = [];
    for (const [from, count] of perHour) {
      for (let i = 0; i < count; i += 1) {
        cycles.push({
          ...context, shiftSessionId: pagi.id, messageId: crypto.randomUUID(), occurredAt: new Date(wib(from).getTime() + i * 30_000), outputAfter: cycles.length + 1,
        });
      }
    }
    await ProductionCycle.bulkCreate(cycles);
    await pagi.update({ output: cycles.length });
    await DefectLog.create({ ...context, shiftSessionId: pagi.id, defectId: 1, qty: 13, occurredAt: wib('13:30') });

    // Shift Malam di tanggal produksi yang sama, tanpa Shoot sama sekali
    malam = await insertSession({ number: 'PROD-20270601-9002', shiftId: 2, from: wib('22:00'), to: wib('06:00', '2027-06-02'), planQty: 900 });
  });

  it('abnormality 09.50–10.20 dipotong per jam: 600 detik di jam 09, 1.200 detik di jam 10', async () => {
    const rows = await oeeRepo.hourly(pagi.id);
    const at = (time) => rows.find((row) => row.hourStart.getTime() === wib(time).getTime());
    expect(rows).toHaveLength(8); // 06 sampai 13 WIB
    expect(at('09:00').abnormalitySec).toBe(600);
    expect(at('10:00').abnormalitySec).toBe(1200);
    expect(at('06:00').setupSec).toBe(1200);
    // Rencana per jam = (detik kerja − break) ÷ CT, dibulatkan ke bawah
    expect(at('07:00').plan).toBe(120);
    expect(at('11:00')).toMatchObject({ breakSec: 3600, plan: 0, actual: 0 });
    expect(rows.map((row) => row.actual)).toEqual([80, 100, 100, 80, 80, 0, 110, 100]);
    expect(at('13:00').ng).toBe(13);
  });

  it('finish shift mengunci KPI: sama dengan hitungan manual hingga 1 desimal persen', async () => {
    await sequelize.transaction((transaction) => oeeService.lockShift(pagi, { transaction }));
    const shift = await OeeShift.findOne({ where: { shiftSessionId: pagi.id } });
    expect(shift).toMatchObject({
      productionDate: '2027-06-01', shiftSec: 28_800, scheduledBreakSec: 3600, actualBreakSec: 3600,
      abnormalitySec: 1800, setupSec: 1200, actual: 650, ng: 13, planQty: 800, operatingSec: 22_200, insufficientData: false,
    });
    expect(shift.lockedAt).toBeInstanceOf(Date);
    expect(shift.availability).toBeCloseTo(0.881, 3);
    expect(shift.performance).toBeCloseTo(0.878, 3);
    expect(shift.quality).toBeCloseTo(0.98, 3);
    expect(shift.oee).toBeCloseTo(0.758, 3);
    expect(shift.efficiency).toBeCloseTo(0.8125, 4);
    // oee_hourly ikut diperbarui terakhir kali
    expect(await OeeHourly.count({ where: { shiftSessionId: pagi.id } })).toBe(8);
  });

  it('hitung ulang sesi yang sudah terkunci ditolak', async () => {
    await expect(oeeService.refreshHourly(pagi)).rejects.toMatchObject({ statusCode: 409, code: 'OEE_LOCKED' });
    await expect(sequelize.transaction((transaction) => oeeService.lockShift(pagi, { transaction })))
      .rejects.toMatchObject({ code: 'OEE_LOCKED' });
  });

  it('shift tanpa Shoot: KPI 0 dengan insufficientData, tanpa error', async () => {
    await sequelize.transaction((transaction) => oeeService.lockShift(malam, { transaction }));
    const shift = await OeeShift.findOne({ where: { shiftSessionId: malam.id } });
    // Shift malam 22:00 WIB: tanggal produksi tetap tanggal mulai, walau berakhir keesokan harinya
    expect(shift).toMatchObject({ productionDate: '2027-06-01', actual: 0, quality: 0, oee: 0, insufficientData: true });
  });

  it('OEE harian dihitung dari komponen, bukan rata-rata persentase', async () => {
    const daily = await OeeDaily.findOne({ where: { machineId: 3, productionDate: '2027-06-01' } });
    const expected = computeOee({
      shiftSec: 960 * 60, scheduledBreakSec: 105 * 60, actualBreakSec: 60 * 60,
      abnormalitySec: 1800, setupSec: 1200, plannedCtSec: 30, actual: 650, ng: 13, planQty: 1700,
    });
    expect(daily).toMatchObject({ shiftCount: 2, actual: 650, ng: 13, planQty: 1700, shiftSec: 57_600 });
    expect(daily.oee).toBeCloseTo(expected.oee, 4);
    expect(daily.oee).not.toBeCloseTo((0.758 + 0) / 2, 2);
  });
});

// ---------------------------------------------------------------------------
// 3. Namespace /andon
// ---------------------------------------------------------------------------

describe('namespace /andon', () => {
  let supervisor;
  let operator;
  let display;
  let server;
  let io;
  let baseUrl;
  const sockets = [];

  beforeAll(async () => {
    [supervisor, operator, display] = await Promise.all(['supervisor@contoh.id', 'operator@contoh.id', 'display@contoh.id'].map(login));
    server = http.createServer(app);
    io = attachRealtime(server);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // Sesi yang mungkin tertinggal dari tes lain diakhiri agar mesin idle
    const open = await api.get('/api/v1/shift-sessions?open=true').set(bearer(operator));
    for (const session of open.body.data) {
      await api.post(`/api/v1/shift-sessions/${session.id}/finish`).set(bearer(operator));
    }
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await new Promise((resolve) => io.close(resolve)); // ikut menutup server HTTP
    await sequelize.close();
  });

  function connect(namespace, token) {
    const socket = connectSocket(`${baseUrl}${namespace}`, {
      auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true,
    });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', reject);
    });
  }

  const emit = (socket, event, payload) => socket.timeout(5000).emitWithAck(event, payload);

  /** Event berikutnya yang memenuhi syarat, atau gagal setelah `timeout` ms. */
  function next(socket, event, match = () => true, timeout = 3000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.off(event, handler); reject(new Error(`${event} tidak datang`)); }, timeout);
      function handler(payload) {
        if (!match(payload)) return;
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
      socket.on(event, handler);
    });
  }

  /** Mengumpulkan event selama `duration` ms (untuk memastikan sesuatu TIDAK dikirim). */
  async function collect(socket, event, duration = 400) {
    const seen = [];
    const handler = (payload) => seen.push(payload);
    socket.on(event, handler);
    await new Promise((resolve) => setTimeout(resolve, duration));
    socket.off(event, handler);
    return seen;
  }

  const change = (type) => (payload) => payload.type === type;

  async function startSession(productionDate) {
    const created = await api.post('/api/v1/work-orders').set(bearer(supervisor))
      .send({ productionDate, shiftId: 1, machineId: 2, itemId: 2, planQty: 300, plannedDandoriMin: 15 });
    expect(created.status).toBe(201);
    for (const action of ['submit', 'approve']) {
      await api.post(`/api/v1/work-orders/${created.body.data.id}/${action}`).set(bearer(supervisor)).send({});
    }
    const started = await api.post('/api/v1/shift-sessions').set(bearer(operator)).send({ workOrderId: created.body.data.id });
    expect(started.status).toBe(201);
    return started.body.data;
  }

  const shoot = (socket, shiftSessionId, messageId = crypto.randomUUID()) => emit(socket, 'shoot', {
    messageId, shiftSessionId, occurredAt: new Date().toISOString(),
  });

  it('akun tanpa andon:read (Operator) ditolak saat tersambung', async () => {
    await expect(connect('/andon', operator)).rejects.toMatchObject({ message: 'FORBIDDEN' });
  });

  it('kode mesin tidak ada dijawab MACHINE_NOT_FOUND', async () => {
    const screen = await connect('/andon', display);
    expect(await emit(screen, 'andon:subscribe', 'MC-99')).toEqual({
      ok: false, error: { code: 'MACHINE_NOT_FOUND', message: 'Mesin MC-99 tidak ditemukan' },
    });
  });

  it('alur lengkap: idle → start → 20 Shoot → abnormality → NG → cron → pindah mesin → finish', async () => {
    const screen = await connect('/andon', display);
    const otherScreen = await connect('/andon', display);
    await emit(otherScreen, 'andon:subscribe', 'MC-01');

    // Mesin tanpa sesi: Mesin idle
    const idle = await emit(screen, 'andon:subscribe', 'mc-02');
    expect(idle).toMatchObject({
      ok: true,
      machine: { code: 'MC-02', name: 'Press 02' },
      workOrder: null,
      output: 0,
      lastCtSec: null,
      state: { state: 'IDLE', abnormality: null },
      downtimeSec: 0,
      hourly: [],
      planning: { teiji: null, segments: [] },
    });
    expect(ms(idle.serverTime)).toBeGreaterThan(Date.now() - 5000);

    // Start shift lewat REST: layar menerima perubahan state, lalu keadaan penuh memuat WO
    const started = next(screen, 'andon:change', change('state'));
    const session = await startSession('2027-05-01');
    expect(await started).toMatchObject({ type: 'state', machineCode: 'MC-02', state: 'RUNNING' });
    const running = await emit(screen, 'andon:subscribe', 'MC-02');
    expect(running.workOrder).toMatchObject({ partNumber: 'P-002', partName: 'Housing Saklar', plannedQty: 300, plannedCtSec: 45 });
    expect(running.planning.segments.map((s) => `${s.row}:${s.kind}`)).toEqual(['daily:setup', 'daily:production', 'actual:production']);
    expect(running.hourly.length).toBeGreaterThan(0);
    expect(running.hourly.at(-1)).toMatchObject({
      actualQty: 0, ngQty: 0, setupSec: 0, abnormalitySec: 0, oee: 0, insufficientData: true,
    });

    // Playground tersambung → Simulator tersambung
    const connected = next(screen, 'andon:change', change('connection'));
    const playground = await connect('/production', operator);
    expect((await emit(playground, 'join', { shiftSessionId: session.id })).ok).toBe(true);
    expect(await connected).toMatchObject({ isConnected: true });

    // 20 Shoot: output mutlak, CT dari Shoot kedua, seluruh selisih occurredAt → serverTime < 2 detik
    const cycles = [];
    const onCycle = (c) => c.type === 'cycle' && cycles.push(c);
    screen.on('andon:change', onCycle);
    const messageId = crypto.randomUUID();
    const twentieth = next(screen, 'andon:change', (c) => c.type === 'cycle' && c.output === 20);
    for (let i = 0; i < 20; i += 1) await shoot(playground, session.id, i === 19 ? messageId : undefined);
    await twentieth;
    screen.off('andon:change', onCycle);
    expect(cycles.map((c) => c.output).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(cycles.find((c) => c.output === 1).lastCtSec).toBeNull();
    expect(cycles.find((c) => c.output === 20).lastCtSec).toEqual(expect.any(Number));
    for (const c of cycles) expect(ms(c.serverTime) - ms(c.occurredAt)).toBeLessThan(2000);

    // Kiriman ulang tidak disiarkan lagi
    const repeats = collect(screen, 'andon:change');
    expect(await shoot(playground, session.id, messageId)).toMatchObject({ ok: true, output: 20, duplicate: true });
    expect((await repeats).filter((c) => c.type === 'cycle')).toEqual([]);

    // Klien yang tersambung di tengah shift: keadaan penuh, lalu perubahan
    const lateScreen = await connect('/andon', display);
    expect(await emit(lateScreen, 'andon:subscribe', 'MC-02')).toMatchObject({ output: 20, isConnected: true });
    const lateCycle = next(lateScreen, 'andon:change', change('cycle'));
    await shoot(playground, session.id);
    expect(await lateCycle).toMatchObject({ output: 21 });

    // Abnormality: STOP di layar MC-02, peringatan lini di layar MC-01
    const stopped = next(screen, 'andon:change', change('state'));
    const alert = next(otherScreen, 'alert:line');
    const ack = await emit(playground, 'state', {
      messageId: crypto.randomUUID(), shiftSessionId: session.id, event: 'ABNORMALITY_START', occurredAt: new Date().toISOString(), abnormalityId: 1,
    });
    expect(ack.ok).toBe(true);
    expect(await stopped).toMatchObject({ state: 'STOP' });
    expect(await alert).toMatchObject({ machineCode: 'MC-02', machineName: 'Press 02', abnormalityCode: 'AB-01', abnormalityName: 'Mold bermasalah' });
    const stop = await emit(screen, 'andon:subscribe', 'MC-02');
    expect(stop.state).toMatchObject({ state: 'STOP', abnormality: { code: 'AB-01', name: 'Mold bermasalah' } });
    expect(stop.planning.segments.at(-1)).toMatchObject({ row: 'actual', kind: 'abnormality' });
    expect(stop.planning.segments.at(-1)).not.toHaveProperty('end');

    await emit(playground, 'state', {
      messageId: crypto.randomUUID(), shiftSessionId: session.id, event: 'ABNORMALITY_END', occurredAt: new Date().toISOString(),
    });

    // Input NG → tabel per jam dikirim seketika
    const hourly = next(screen, 'andon:change', change('hourly'));
    const ng = await api.post(`/api/v1/shift-sessions/${session.id}/defects`).set(bearer(operator)).send({ defectId: 1, qty: 1 });
    expect(ng.status).toBe(201);
    const rows = (await hourly).rows;
    expect(rows.reduce((sum, row) => sum + row.ngQty, 0)).toBe(1);
    expect(rows.reduce((sum, row) => sum + row.actualQty, 0)).toBe(21);

    // Cron 5 menit: oee_hourly diperbarui, layar menerima bentuk yang sama
    const periodic = next(screen, 'andon:change', change('hourly'));
    expect(await aggregateOnce()).toBeGreaterThanOrEqual(1);
    expect(await periodic).toMatchObject({ machineCode: 'MC-02', downtimeSec: expect.any(Number), planning: { segments: expect.any(Array) } });
    const stored = await OeeHourly.findAll({ where: { shiftSessionId: session.id } });
    expect(stored.reduce((sum, row) => sum + row.actual, 0)).toBe(21);

    // Pindah ke MC-01: perubahan MC-02 tidak lagi sampai ke layar itu
    await emit(screen, 'andon:subscribe', 'MC-01');
    const afterSwitch = collect(screen, 'andon:change');
    await shoot(playground, session.id);
    expect(await afterSwitch).toEqual([]);
    await emit(screen, 'andon:subscribe', 'MC-02');

    // Playground putus → Simulator terputus
    const disconnected = next(screen, 'andon:change', change('connection'));
    playground.disconnect();
    expect(await disconnected).toMatchObject({ isConnected: false });
    expect((await emit(screen, 'andon:subscribe', 'MC-02')).isConnected).toBe(false);

    // Finish shift → kembali idle; KPI sesi terkunci
    const finished = next(screen, 'andon:change', change('state'));
    const finish = await api.post(`/api/v1/shift-sessions/${session.id}/finish`).set(bearer(operator));
    expect(finish.status).toBe(200);
    expect(await finished).toMatchObject({ state: 'IDLE' });
    expect(await emit(screen, 'andon:subscribe', 'MC-02')).toMatchObject({ workOrder: null, output: 0, state: { state: 'IDLE' } });
    expect(await OeeShift.findOne({ where: { shiftSessionId: session.id } })).toMatchObject({ actual: 22, ng: 1, planQty: 300 });
  });

  it('WO dibatalkan saat berjalan → layar menerima IDLE, KPI sesi terkunci', async () => {
    const screen = await connect('/andon', display);
    await emit(screen, 'andon:subscribe', 'MC-02');
    const session = await startSession('2027-05-02');

    const idle = next(screen, 'andon:change', (c) => c.type === 'state' && c.state === 'IDLE');
    const cancelled = await api.post(`/api/v1/work-orders/${session.workOrderId}/cancel`).set(bearer(supervisor)).send({ reason: 'Uji Andon' });
    expect(cancelled.status).toBe(200);
    expect(await idle).toMatchObject({ machineCode: 'MC-02' });
    expect(await OeeShift.count({ where: { shiftSessionId: session.id } })).toBe(1);
  });
});

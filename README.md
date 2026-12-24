# Andon Backend · P5–P10

BE untuk dashboard Andon OEE, sesuai modul **P5 · Autentikasi, Hak Akses & Masterdata**, **P6 · Work Order & Playground**, **P7 · Mesin Keadaan & Layanan Ingest**, **P9 · Layanan OEE & Kanal Realtime**, **P10 · Laporan & drill-down**, dan kontrak API di repo FE (`dashboard-starter`).

Isi:

- Login dengan access token (JWT) + refresh token di cookie httpOnly, rotasi, dan deteksi pemakaian ulang
- RBAC berbasis izin `modul:aksi` untuk 4 peran: Admin, Supervisor, Operator, Display
- CRUD 8 masterdata lewat satu `crud.factory`: shift, mesin, item, abnormality, setup produksi, defect, pengguna, peran
- `GET /work-orders` dengan filter baris: tanpa izin `workorder:read_all` (Operator), hanya mesin yang dipegang
- P6: rencana bulanan dari Excel (pratinjau per baris, simpan semua atau tidak sama sekali), work order harian dengan alur persetujuan dan riwayat status, start/finish shift lewat REST, dan Shoot lewat Socket.IO `/production` dengan ack
- P7: mesin keadaan (abnormality, break, dandori) lewat event `state` yang idempoten dan berurutan, log keadaan dan downtime, CT aktual dari view `v_cycle_ct`, input NG lewat REST, status koneksi Playground, dan pencatatan event yang ditolak
- P9: layanan OEE (`computeOee`, agregasi per jam dengan raw SQL, tabel `oee_hourly`/`oee_shift`/`oee_daily`, cron 5 menit, penguncian KPI saat finish shift) dan namespace Socket.IO `/andon` (keadaan penuh lalu perubahan bernilai mutlak, peringatan lini `alert:line`, status Playground) untuk layar Andon
- P10: laporan Production Analytics (produktivitas, Pareto NG, downtime, OEE) dengan satu filter bersama, drill-down berhalaman yang totalnya sama dengan angka batang, breakdown OEE tersimpan vs dihitung ulang, indeks yang diukur dengan EXPLAIN ANALYZE, dan generator data 7 hari
- OpenAPI di `/api/docs`, koleksi Postman, dan suite tes otomatis

Stack: Node.js 20+, Express 5, Sequelize 6, PostgreSQL, Zod, bcryptjs, jsonwebtoken, Socket.IO 4, multer, ExcelJS. ES Module, seperti project P4.

## Progres P02–P10

- [Kasus uji dan matriks QA](docs/QA-P02-P06.md) mencakup alur dashboard, autentikasi, masterdata, dan Playground.
- [Kasus uji P7](docs/QA-P07.md): mesin keadaan, idempotensi, NG, status koneksi, dan SQL pembuktian untuk Playground.
- [Kasus uji P9](docs/QA-P09.md): rumus OEE dan dataset contoh, pemotongan downtime per jam, penguncian KPI, layar Andon, latensi 20 Shoot, shift malam.
- [Kasus uji P10](docs/QA-P10.md): filter laporan, Pareto, drill-down = angka batang, breakdown OEE, EXPLAIN ANALYZE sebelum/sesudah indeks.
- [Latihan mandiri P04](latihan/p04/README.md) berisi CRUD produk dan autentikasi dengan database terpisah serta koleksi Postman.
- Jalankan bersama branch `feat/p02-p06-integrated` di dashboard untuk latihan Vue P03 dan alur tim P05–P06.

## Menjalankan di laptop

```bash
npm install
cp .env.example .env          # isi DATABASE_URL dan JWT_ACCESS_SECRET
npm run db:migrate
npm run db:seed               # sekali saja di awal
npm run dev                   # REST dan Socket.IO di http://localhost:3000
```

Akun uji (kata sandi `password123`):

| Email | NIK | Peran | Catatan |
| --- | --- | --- | --- |
| admin@contoh.id | 10001 | Admin | Satu-satunya yang boleh menulis masterdata dan membaca daftar pengguna |
| supervisor@contoh.id | 10002 | Supervisor | |
| operator@contoh.id | 10003 | Operator | Memegang MC-01 dan MC-02 |
| display@contoh.id | 10004 | Display | Layar Andon; hanya boleh membaca mesin |

`npm run db:reset` mengosongkan basis data lalu migrasi dan seed ulang.

Work order contoh P6 (tanggal 23 Nov 2026) untuk kelas: tiga `APPROVED` di mesin Operator (dua di MC-01 untuk menguji `MACHINE_BUSY`), dua `WAITING_APPROVAL`, satu `DRAFT`. `PROD-20261123-0001` sengaja ber-CT 3 detik agar auto-shoot terasa saat demo. Berkas rencana contoh ada di `docs/contoh/` (lihat bagian Rencana bulanan).

## Perintah

| Perintah | Kegunaan |
| --- | --- |
| `npm run dev` | Server dengan restart otomatis |
| `npm start` | Server tanpa restart otomatis (staging) |
| `npm test` | Semua tes; memakai `DATABASE_URL_TEST` dan mengosongkannya |
| `npm run db:migrate` | Jalankan migrasi yang belum jalan |
| `npm run db:seed` | Isi data awal |
| `npm run db:seed:p6` | Tambah work order contoh P6 saja; aman diulang (untuk basis data yang sudah di-seed di P5) |
| `npm run contoh:rencana` | Buat ulang berkas rencana contoh di `docs/contoh/` |
| `npm run data:laporan` | Data produksi tiruan 7 hari sampai kemarin (MC-01, MC-02, Pagi + Malam, sudah dikunci) untuk halaman Analitik; `-- 2026-12-01 14` untuk tanggal dan jumlah hari lain. Aman diulang (WO `DEMO-…` lama dihapus dulu) |
| `npm run explain:laporan` | EXPLAIN ANALYZE query drill-down utama; `-- <tanggal> <id mesin>` |
| `npm run db:reset` | Ulang dari nol |

Perintah `db:*` memakai `sequelize-options.cjs` lewat `--options-path`. Bila memanggil `npx sequelize-cli` langsung, tambahkan `--options-path sequelize-options.cjs`. Berkas ini sengaja bukan `.sequelizerc`: di package `"type": "module"`, Node versi baru membaca berkas tanpa ekstensi sebagai ES Module sehingga `require()` di dalamnya gagal.

## Struktur

```
src/
  config/        env.js (variabel wajib), database.js, config.cjs (untuk sequelize-cli)
  models/        index.js: semua model dan relasinya
  repositories/  query yang dipakai ulang (izin pengguna, mesin milik pengguna, item per mesin),
                 oee.repository + sql/hourly.sql (agregasi OEE per jam, raw SQL),
                 report.where (filter laporan → WHERE), report.repository (query laporan, fungsi window)
  services/      logika: token, auth, crud.factory, masterdata, work order, rencana bulanan
                 (planWorkbook: baca .xlsx), sesi shift + input NG, shiftTime,
                 machineState (tabel transisi, log keadaan dan downtime),
                 oee.calc (computeOee, fungsi murni), oee.service (tabel per jam,
                 penguncian KPI, OEE harian), planning (grafik Planning, idle),
                 andon.service (keadaan penuh layar Andon + kiriman perubahan),
                 report.service (laporan dan drill-down P10)
    handlers/    event socket: cycle.handler (shoot), state.handler (state), schemas (Zod per event)
  realtime/      Socket.IO: handshake (socketAuth), namespace /production (dispatcher + antrean per sesi),
                 namespace /andon (layar Andon, P9), hub (kirim ke /andon dari layanan dan cron)
  workers/       aggregator.js: cron OEE per jam (node-cron, 5 menit)
  validators/    schema Zod (aturannya sama dengan form FE)
  constants.js   daftar tetap: kelompok penyebab abnormality, tindakan defect,
                 status dan aksi work order (WO_ACTIONS), keadaan mesin dan
                 tabel transisinya (STATE_RULES)
  controllers/   baca request → panggil service → kirim respons
  routes/        URL + middleware: authenticate → authorize → controller
  middleware/    authenticate, authorize, validate, reportFilter (filter laporan P10), errorHandler
migrations/ seeders/   .cjs, dibaca sequelize-cli
docs/          openapi.yaml, INTEGRASI-FE.md, contoh/ (berkas rencana bulanan untuk kelas)
scripts/       buat-contoh-rencana.js, buat-data-laporan.js (+ lib/dataLaporan.js), explain-laporan.js
postman/       koleksi + environment
tests/         Vitest + supertest
```

## Endpoint

Semua di `/api/v1`. Respons sukses `{ data }` atau `{ data, meta }`; error `{ error: { code, message, details } }`.

| Metode | Path | Izin |
| --- | --- | --- |
| POST | `/auth/login`, `/auth/refresh`, `/auth/logout` | - |
| GET | `/auth/me` | login |
| GET | `/{shifts,items,abnormalities,production-setups,defects,roles}` dan `/:id` | `masterdata:read` |
| GET | `/machines`, `/machines/:id` | `masterdata:read` atau `andon:read` |
| GET | `/users`, `/users/:id` | `user:read` (berisi email dan NIK semua orang) |
| POST, PATCH | semua masterdata di atas | `masterdata:write` |
| GET | `/work-orders`, `/work-orders/:id` (detail + `history`) | `workorder:read`; tanpa `workorder:read_all` hanya mesin yang dipegang |
| POST | `/work-orders`, `/work-orders/generate` | `workorder:write` |
| POST | `/work-orders/:id/submit` | `workorder:write` |
| POST | `/work-orders/:id/approve`, `/reject`, `/cancel` | `workorder:approve` |
| GET | `/monthly-plans?month=`, `/monthly-plans/template` | `workorder:write` |
| POST | `/monthly-plans/preview`, `/monthly-plans/commit` (multipart `file` + `month`) | `workorder:write` |
| GET, POST | `/shift-sessions` (`?open=true`), `/shift-sessions/:id`, `/shift-sessions/:id/finish` | `production:operate`, hanya mesin yang dipegang |
| POST | `/shift-sessions/:id/defects` (input NG, P7) | `production:operate`, hanya mesin yang dipegang |
| GET | `/reports/{productivity,defects,downtime,oee}` dan drill-down-nya (P10) | `analytics:read` |

Izin dibaca dari basis data per pengguna di setiap request, bukan dari token. Akibatnya pengguna yang dinonaktifkan langsung ditolak (`401 USER_INACTIVE`) walau access token-nya belum habis, dan perubahan peran langsung berlaku.

Aturan per entitas:

| Entitas | Aturan |
| --- | --- |
| Shift | Jam antarshift aktif tidak bertumpang tindih, termasuk lintas tengah malam |
| Pengguna | NIK dan email unik (tanpa peduli huruf besar/kecil). Ganti kata sandi = semua sesi lama dicabut |
| Peran | Tidak bisa dinonaktifkan selama dipakai pengguna aktif |
| Item, Mesin | Part number dan kode mesin unik; cycle time > 0. Mesin menyimpan `itemIds` (tabel `machine_items`) |
| Abnormality | `causeGroup`: `MAN`, `MACHINE`, `MATERIAL`, `METHOD`, `ENVIRONMENT` |
| Defect | `action`: `REWORK`, `SCRAP` |
| Setup produksi | `standardMinutes` > 0 |

Daftar menerima `?search=&active=true|false&page=1&limit=20` (limit maks. 100); `/users` juga `?roleId=`. Masterdata tidak dihapus: `DELETE` dijawab `405`, nonaktifkan dengan `PATCH { "isActive": false }`.

## P6: work order dan Playground

### Rencana bulanan

Dua langkah: **pratinjau** membaca dan memvalidasi berkas per baris tanpa menyimpan apa pun; **simpan** memvalidasi ulang berkas yang sama lalu menyimpan seluruhnya atau tidak sama sekali (satu transaksi). Satu baris bermasalah → `422 PLAN_HAS_ERRORS` dan tidak ada yang tersimpan. Menyimpan ulang satu bulan menimpa rencana bulan itu.

Bentuk berkas (`GET /monthly-plans/template`): lembar pertama, baris 1 judul kolom, data mulai baris 2.

| Tanggal | Mesin | Part | Shift | Rencana | CT (detik) | Dandori (menit) |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-01 | MC-01 | P-001 | Pagi | 800 | 30 | 15 |

Tanggal boleh sel tanggal Excel, teks `YYYY-MM-DD`, atau `DD/MM/YYYY`. CT kosong = CT item; Dandori kosong = 0. Kode dan nama shift tidak peka huruf besar/kecil. Field `line` di pratinjau adalah nomor baris di Excel.

Pesan per baris: tanggal kosong/tidak valid/di luar bulan; mesin, part, atau shift tidak ditemukan atau nonaktif; part tidak terdaftar di mesin (`machine_items`); rencana bukan bilangan bulat > 0; CT ≤ 0; dandori bukan bilangan bulat ≥ 0; duplikat tanggal + mesin + shift di berkas yang sama.

Berkas contoh untuk kelas (bulan `2026-12`), dibuat `npm run contoh:rencana`:

| Berkas | Isi |
| --- | --- |
| `docs/contoh/rencana-2026-12-bersih.xlsx` | 81 baris benar |
| `docs/contoh/rencana-2026-12-bermasalah.xlsx` | 81 baris, 8 bermasalah: baris 5 (mesin MC-09), 9 (part tidak terdaftar di mesin), 14 (di luar bulan), 20 (rencana 0), 26 (shift Sore), 31 (part nonaktif), 37 (CT bukan angka), 42 (duplikat baris 40) |

### Work order harian

`POST /work-orders/generate { productionDate }` membuat WO `DRAFT` dari rencana tanggal itu; aman dipanggil ulang (baris yang sudah punya WO dilewati). Nomor `PROD-YYYYMMDD-NNNN` dibuat BE, berurutan per tanggal (advisory lock per tanggal, aman untuk request bersamaan).

| Dari | Aksi | Ke | Izin |
| --- | --- | --- | --- |
| DRAFT | `submit` | WAITING_APPROVAL | `workorder:write` |
| WAITING_APPROVAL | `approve` | APPROVED | `workorder:approve` |
| WAITING_APPROVAL | `reject` + alasan | REJECTED | `workorder:approve` |
| DRAFT, WAITING_APPROVAL, APPROVED, IN_PROGRESS | `cancel` + alasan | CANCELLED | `workorder:approve` |
| APPROVED | start shift | IN_PROGRESS | `production:operate` |
| IN_PROGRESS | finish shift | FINISHED | `production:operate` |

Tabelnya ada di `WO_ACTIONS` (`src/constants.js`); route, service, dan pesan error membacanya. Perpindahan lain → `409 INVALID_TRANSITION` (`details: { status, action }`). Alasan kosong atau hanya spasi → `400 REASON_REQUIRED` (diperiksa sebelum status). Baris WO dikunci (`SELECT … FOR UPDATE`), jadi dua Supervisor yang menekan Setujui bersamaan: satu berhasil, satu `INVALID_TRANSITION`. Setiap perpindahan dicatat di `work_order_histories` dan dikirim sebagai `history` di `GET /work-orders/:id`. Membatalkan WO `IN_PROGRESS` ikut menutup sesi shift-nya.

Bentuk WO tetap seperti P5 (`planQty`, objek `machine` dan `item`), ditambah `shiftId`, `shift`, `plannedCtSec`, `plannedDandoriMin`, `monthlyPlanId`, `statusReason`. Materi FE P06 memakai nama datar (`machineCode`, `partNumber`, `plannedQty`); pemetaannya di `src/api/workOrders.js` FE.

### Sesi shift dan Socket.IO `/production`

| Langkah | Jalur | Yang terjadi |
| --- | --- | --- |
| Start shift | `POST /shift-sessions { workOrderId }` | Sesi dibuat, WO `IN_PROGRESS`, keadaan `RUNNING`, output 0. Mesin masih punya sesi terbuka → `409 MACHINE_BUSY` dengan `details.shiftSessionId` |
| Masuk room | socket `join { shiftSessionId }` | Ack `{ ok: true, output, state, since }`. Kirim lagi setiap kali tersambung |
| Shoot | socket `shoot { messageId, shiftSessionId, occurredAt }` | Satu baris `production_cycles`; ack `{ ok: true, output }` setelah COMMIT |
| Finish shift | `POST /shift-sessions/:id/finish` | Sesi ditutup, keadaan `IDLE`, WO `FINISHED` |

Socket.IO memakai host dan port yang sama dengan REST. Token dikirim di handshake (`auth: (cb) => cb({ token })`), bukan cookie. Handshake ditolak → `connect_error` dengan `err.message` `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `TOKEN_INVALID`, `USER_INACTIVE`, atau `FORBIDDEN`. Origin FE harus ada di `CORS_ORIGIN` (dipakai REST dan Socket.IO).

Aturan Shoot:

- **Idempoten per `messageId`**: kiriman ulang dijawab `{ ok: true, output, duplicate: true }` dengan output setelah kiriman pertama, tanpa menyimpan lagi, juga setelah sesi ditutup (agar antrean P7 bisa dikosongkan).
- **Berurutan per sesi**: baris sesi dikunci (`SELECT … FOR UPDATE`), jadi Shoot yang datang bersamaan mendapat output unik dan berurutan. `shift_sessions.output` selalu sama dengan `COUNT(*)` siklus sesi itu.
- Ack gagal `{ ok: false, error: { code, message } }`: `VALIDATION_ERROR`, `NOT_FOUND` (sesi tidak ada atau mesin lain), `SESSION_CLOSED`, `MACHINE_NOT_RUNNING`, `INVALID_TIME` (lebih dari 60 detik di masa depan, atau sebelum shift dimulai dengan toleransi 60 detik untuk selisih jam tablet).

Cek cepat jumlah Shoot di basis data (kasus uji "Shoot 10 kali → output 10"):

```sql
SELECT shift_session_id, COUNT(*) FROM production_cycles GROUP BY 1;
SELECT id, output FROM shift_sessions;
```

## P7: mesin keadaan dan layanan ingest

Migrasi `…30000001` menambah `machine_state_logs`, `downtime_logs`, `defect_logs`, `machine_connections`, `ingest_errors`, kolom `production_cycles.state_log_id`, dan view `v_cycle_ct`. Sesi P6 yang masih terbuka saat migrasi mendapat baris keadaan berjalannya. Jalankan `npm run db:migrate`.

### Event `state` di `/production`

Mesin selalu berada di tepat satu keadaan. Setiap perpindahan menutup satu baris `machine_state_logs` dan membuka berikutnya, sehingga durasi tiap keadaan bisa dijumlahkan dari log. Start shift (→ `RUNNING`) dan finish shift (→ `IDLE`) tetap lewat REST.

| `event` | Dari | Ke | Wajib | `downtime_logs` |
| --- | --- | --- | --- | --- |
| `ABNORMALITY_START` | RUNNING | STOP | `abnormalityId` (aktif) | buka `ABNORMALITY` |
| `ABNORMALITY_END` | STOP | RUNNING | | tutup + `duration_sec` |
| `BREAK_START` | RUNNING | BREAK | | buka `BREAK` |
| `BREAK_END` | BREAK | RUNNING | | tutup |
| `SETUP_START` | RUNNING | SETUP | `productionSetupId` (aktif) | buka `SETUP` |
| `SETUP_END` | SETUP | RUNNING | | tutup |

Payload `{ messageId, shiftSessionId, event, occurredAt, abnormalityId?, productionSetupId? }`, ack `{ ok: true, state, since }`. Tabelnya `STATE_RULES` di `src/constants.js`; FE menyalinnya di `src/config/machineActions.js`.

| Masalah | Penangkal di BE |
| --- | --- |
| Event ganda (ack hilang, Playground kirim ulang) | `message_id` unik di `production_cycles` dan `machine_state_logs`, dicek sebelum validasi transisi. Kiriman ulang dijawab sama + `duplicate: true`, juga setelah sesi ditutup |
| Event terlambat (antrean dikirim setelah koneksi pulih) | Semua perhitungan memakai `occurredAt` dari tablet. Shoot terlambat masuk ke segmen RUNNING tempat waktunya jatuh; event `state` yang lebih awal dari keadaan berjalan ditolak `LATE_EVENT` |
| Urutan tertukar (handler async berjalan bersamaan, dua tablet satu mesin) | Antrean per sesi di `src/realtime/production.js`, dipasang seketika saat event tiba; ditambah kunci baris sesi di transaksi |
| Server mati di tengah jalan | Ack baru dikirim setelah COMMIT; Playground menyimpan event yang belum di-ack di `localStorage` dan mengirim ulang dengan `messageId` sama |

Kode ack gagal: `INVALID_TRANSITION` (`details: { state, event }`), `MACHINE_NOT_RUNNING`, `LATE_EVENT`, `INVALID_TIME`, `SESSION_CLOSED`, `NOT_FOUND` (sesi, atau jenis abnormality/setup tidak ada atau nonaktif), `VALIDATION_ERROR`. Semua penolakan dicatat di `ingest_errors` (event, payload, kode, pesan, pengguna). Event tanpa fungsi ack diabaikan.

`join` kini menjawab `{ ok: true, output, ng, state, since, totals }`, dan `GET /shift-sessions/:id` membawa `ng` dan `totals` (detik STOP/BREAK/SETUP yang sudah selesai), sehingga Playground bisa memulihkan panel ringkasan setelah halaman dimuat ulang. Finish shift (dan batal WO yang sedang berjalan) menutup keadaan dan jeda yang masih terbuka.

### CT aktual dan downtime dibaca dari log

CT aktual tidak disimpan saat Shoot tiba (Shoot terlambat akan merusak CT Shoot sesudahnya), tetapi dihitung di view dengan `LAG` per segmen RUNNING. Shoot pertama tiap segmen bernilai `NULL`. Sejak P7 kolom `production_cycles.ct_sec` tidak diisi lagi.

```sql
SELECT occurred_at, ct_actual_sec FROM v_cycle_ct WHERE shift_session_id = :id ORDER BY occurred_at;

-- Total jeda satu sesi, termasuk yang masih berjalan. Break tercatat, tetapi bukan downtime di OEE.
SELECT type, SUM(COALESCE(duration_sec, EXTRACT(EPOCH FROM now() - started_at))) AS detik
FROM downtime_logs WHERE shift_session_id = :id GROUP BY type;
```

### Input NG

`POST /shift-sessions/:id/defects { defectId, qty, note? }` → `201 { data: { id, defectId, qty, note, ngTotal, defect } }`. Lewat REST (bukan antrean) karena aturan "total NG tidak melebihi actual" harus ditolak seketika: `422 NG_EXCEEDS_ACTUAL`, pesan berisi sisa maksimal, `details: { actual, ng, maxQty }`. Baris sesi dikunci, jadi dua laporan bersamaan tidak sama-sama lolos. Defect tidak ada atau nonaktif → `400 VALIDATION_ERROR` di field `defectId`; sesi sudah ditutup → `409 SESSION_CLOSED`.

### Status koneksi

`pingInterval` 5 detik dan `pingTimeout` 10 detik, jadi tablet yang mati terdeteksi dalam sekitar 15 detik. `join` memasukkan socket ke room `machine:<id>` dan menandai `machine_connections.is_connected = TRUE`; saat socket terakhir di room itu putus, mesin ditandai terputus. Memuat ulang halaman di tablet kedua tidak membuat mesin terputus. Durasi terputus tidak masuk `downtime_logs`. Di P9 status ini menjadi penanda "Simulator terputus" di layar Andon (`isConnected`).

### Bukti di basis data (skenario uji modul)

```sql
SELECT COUNT(*) FROM production_cycles WHERE shift_session_id = :id;              -- = output di layar
SELECT state, started_at, ended_at, message_id FROM machine_state_logs WHERE shift_session_id = :id ORDER BY started_at;
SELECT type, started_at, ended_at, duration_sec FROM downtime_logs WHERE shift_session_id = :id;
SELECT event, code, message, payload, created_at FROM ingest_errors ORDER BY id DESC LIMIT 20;
SELECT * FROM machine_connections;
```

Semua skenario uji di modul P7 ada sebagai tes otomatis di `tests/p7.test.js` (kecuali "matikan server saat Playground mengirim", yang diuji dari Playground: lihat `docs/QA-P07.md`).

## P9: layanan OEE dan kanal realtime

Sesuai modul **P9 · Layanan OEE & Kanal Realtime**. Migrasi `20261214000001-p9-oee.cjs` menambah tiga tabel hasil OEE. Namespace `/andon` (izin `andon:read`: Display, Supervisor, Admin) mengirim keadaan penuh lalu perubahan. Kontrak lengkap di [`docs/INTEGRASI-FE.md`](docs/INTEGRASI-FE.md#namespace-andon-p9).

### Rumus dan kamus aturan (`src/services/oee.calc.js`)

Satu fungsi murni `computeOee`, dipakai tabel per jam, penguncian KPI shift, dan OEE harian. **Aturan emas**: Andon dan Analytics tidak menghitung ulang KPI di klien.

| Angka | Rumus |
| --- | --- |
| Waktu tersedia | durasi shift − break terjadwal |
| Waktu operasi | waktu tersedia − total downtime |
| Availability | waktu operasi ÷ waktu tersedia |
| Performance | (CT rencana × total actual) ÷ waktu operasi |
| Quality | (total actual − total NG) ÷ total actual |
| OEE | Availability × Performance × Quality |
| Efficiency | output aktual ÷ output rencana |

| Aturan | Implementasi |
| --- | --- |
| Break | Break terjadwal mengurangi waktu tersedia; kelebihan di atas jadwal menjadi planned downtime |
| Abnormality | Unplanned downtime, mengurangi waktu operasi |
| Setup | Planned downtime, mengurangi waktu operasi |
| Idle | Jeda Running tanpa Shoot > 2 × CT rencana (`IDLE_GAP_FACTOR` di `services/planning.js`). Tidak mengurangi Availability; tampil terpisah di grafik Planning |
| CT aktual | View `v_cycle_ct`; Shoot pertama tiap segmen Running tidak punya CT |
| Rencana per jam | (detik kerja di jam itu − break di jam itu) ÷ CT rencana, dibulatkan ke bawah |
| Tanggal produksi | Tanggal mulai shift dalam WIB, walau shift melewati tengah malam |
| NG | Seluruh NG (rework maupun scrap) mengurangi Quality |
| Pembagi nol | Komponen bernilai 0 dan `insufficientData: true` |

Contoh hitung modul (shift 480 menit, break 60, abnormality 30, setup 20, CT 30 detik, actual 650, NG 13, rencana 800) menghasilkan A 88,1%, P 87,8%, Q 98,0%, OEE 75,8%, Efficiency 81,3%. Contoh ini adalah tes pertama `tests/p9.test.js`, dan diulang di basis data dengan shift Pagi seeder (06:00–14:00, break 60 menit).

Performance tidak dibatasi 100%, sesuai rumus modul. Di menit-menit awal jam pertama (waktu operasi baru beberapa detik) Performance dan OEE per jam bisa jauh di atas 100%; bila tim pemateri ingin batas atas, ubah `computeOee`, bukan FE.

### Agregasi per jam dengan raw SQL (`src/repositories/sql/hourly.sql`)

Satu query (CTE + `generate_series` + `FILTER`) menghasilkan per jam: detik kerja, actual, NG, detik dandori, detik abnormality (line stop), detik break, dan rencana. Downtime yang melintasi batas jam dipotong dengan `LEAST`/`GREATEST`: abnormality 09.50–10.20 menyumbang 600 detik ke jam 09 dan 1.200 detik ke jam 10. Dijalankan lewat `sequelize.query` dengan `replacements` (`src/repositories/oee.repository.js`).

Bedanya dengan query di modul: `now()` diganti `:now` (dikirim dari kode, agar bisa diuji) dan kolom akhir sesi bernama `finished_at`. Untuk menjalankannya di psql: `psql "$DATABASE_URL" -v sessionId=12 -v now="'now'" -f src/repositories/sql/hourly.sql`.

### Tabel hasil

| Tabel | Isi | Ditulis oleh |
| --- | --- | --- |
| `oee_hourly` | satu jam satu sesi: masukan + KPI jam itu; unik `(shift_session_id, hour_start)` | cron 5 menit (upsert `updateOnDuplicate`) dan finish shift |
| `oee_shift` | KPI final satu sesi, `locked_at` | transaksi finish shift (juga WO dibatalkan saat berjalan) |
| `oee_daily` | KPI per mesin per tanggal produksi; unik `(machine_id, production_date)` | dihitung ulang setiap ada `oee_shift` baru di tanggal itu |

- **Shift berjalan vs selesai**: untuk shift berjalan, durasi shift = waktu sejak start shift; saat finish shift, durasi shift dari masterdata (`shifts`: jam mulai, jam selesai, `break_minutes`). WO tanpa shift memakai durasi sesi, dan break yang terjadi dianggap terjadwal.
- **Terkunci**: setelah `oee_shift` ditulis, `refreshHourly` dan `lockShift` untuk sesi itu ditolak `409 OEE_LOCKED`.
- **OEE harian dari komponen**: jumlah detik dan pcs seluruh `oee_shift` di tanggal itu dimasukkan ke `computeOee` yang sama, bukan rata-rata persentase. CT rencana harian = rata-rata berbobot actual.
- **Tabel per jam di layar**: dihitung langsung saat keadaan penuh disusun (bukan dibaca dari `oee_hourly`), agar layar yang baru tersambung tidak tertinggal sampai 5 menit.

### Cron (`src/workers/aggregator.js`)

`node-cron` setiap 5 menit (zona `Asia/Jakarta`): untuk setiap sesi yang masih berjalan, query per jam dijalankan, hasilnya di-upsert ke `oee_hourly`, lalu dikirim ke layar sebagai `andon:change` `hourly`. Satu sesi gagal tidak menghentikan sesi lain. Cron hanya boleh berjalan di **satu** instance: isi `OEE_CRON=off` di instance lain.

### Socket.IO `/andon`: keadaan penuh lalu perubahan

```
layar → andon:subscribe 'MC-01'  → ack: keadaan penuh { ok, machine, workOrder, output, lastCtSec, state,
                                        isConnected, downtimeSec, hourly, planning, serverTime }
server → andon:change            → { type: cycle | state | hourly | connection, machineCode, ...nilai mutlak, serverTime }
server → alert:line (semua layar) → { machineCode, machineName, abnormalityCode, abnormalityName, since, serverTime }
```

- **Room `andon:<kode mesin>`**: satu layar melanggan satu mesin; subscribe ke mesin lain mengeluarkan socket dari room sebelumnya. Room hilang saat putus, jadi layar wajib subscribe ulang setiap tersambung.
- **`src/realtime/hub.js`** (`src/realtime.js` di modul): `init(io)`, `andon(machineCode, change)`, `alertLine(payload)`. HTTP API, kedua namespace, dan cron berjalan di satu proses, jadi handler `/production` bisa langsung mengirim ke `/andon`. Bila API dijalankan di beberapa proses, dibutuhkan Socket.IO Redis adapter atau `LISTEN/NOTIFY`.
- **Setelah menyimpan**: `cycle.handler` dan `state.handler` mengirim perubahan setelah COMMIT, tanpa menunggu cron (cron 5 menit tidak memenuhi target 2 detik). Pengirimannya tidak ditunggu ack. Kiriman ulang (`duplicate`) tidak dikirim lagi.
- **Nilai mutlak**: `output: 431`, bukan `+1`. Pesan ganda atau terlewat tidak merusak layar.
- **`state` ringkas**: tanpa nama abnormality dan total downtime; layar meminta keadaan penuh lagi. Start shift, finish shift, dan WO yang dibatalkan saat berjalan juga dikirim sebagai `state` (RUNNING/IDLE).
- **`hourly`** (`rows`, `downtimeSec`, `planning`): dari cron, dan seketika setelah input NG.
- **Latensi**: `cycle` membawa `occurredAt` (tombol Shoot ditekan) dan `serverTime` (saat dikirim). Selisih 20 Shoot adalah bukti DoD #02; tes otomatis memeriksa semuanya < 2 detik.
- **Akun layar**: peran Display (`display@contoh.id`) hanya punya `andon:read`. Login sekali di perangkat layar; refresh token di cookie memperbarui access token, dan rotasi refresh token menjaga sesi tetap hidup selama layar menyala (berakhir sendiri bila mati lebih dari `REFRESH_TOKEN_TTL_DAYS`). Perangkat hilang: nonaktifkan akun atau cabut keluarga tokennya.

### Grafik Planning (`src/services/planning.js`)

`planning.segments`: `{ row, start, end?, kind }` dalam UTC.

- `monthly`: rencana bulanan WO (bila WO dibentuk dari rencana bulanan), `daily`: rencana WO. Keduanya dandori di awal jam shift lalu produksi selama `qty × CT`; produksi yang melewati `teiji` (akhir jam shift) adalah rencana lembur.
- `actual`: log keadaan sesi; keadaan berjalan tanpa `end`. Segmen Running dipecah menjadi `production` dan `idle` (jeda tanpa Shoot > 2 × CT). Sesi yang mulai setelah jam shift diberi segmen `idle` di depannya.
- Jam shift hanya dipakai bila start shift berada dalam 12 jam dari jam mulai shift WO. WO bertanggal lain yang dijalankan hari ini (data latihan) memakai waktu start shift dan `teiji: null`.

## P10: laporan dan drill-down

Sesuai modul **P10 · Laporan & drill-down**. Kontrak untuk FE di [`docs/INTEGRASI-FE.md`](docs/INTEGRASI-FE.md#laporan-production-analytics-p10), skema lengkap di `/api/docs` (tag Laporan), kasus uji dan hasil EXPLAIN di [`docs/QA-P10.md`](docs/QA-P10.md).

### Satu filter, satu pembangun WHERE

```
GET /reports/… ?from&to&machineIds&shiftIds&itemIds&groupBy
  → middleware/reportFilter.js   Zod; salah → 400 INVALID_FILTER; hasil di req.reportFilter
  → report.service               aturan angka, computeOee untuk KPI periode
  → report.repository            raw SQL, WHERE dari report.where.build(filter, alias)
```

Migrasi `20261221000001-p10-report-context.cjs` menyalin konteks laporan (`production_date`, `shift_id`, `item_id`, dan `machine_id` untuk Shoot) dari sesi ke setiap tabel fakta: `shift_sessions`, `production_cycles`, `downtime_logs`, `defect_logs`, `oee_shift`. Baris lama diisi dari sesi/WO di migrasi yang sama. Dengan begitu `build()` cukup satu untuk semua tabel dan indeks `(machine_id, production_date)` bisa dibuat. Penulis baris (start shift, handler Shoot/state, input NG, `lockShift`) mengisi kolom itu lewat `reportContext(session)` di `services/machineState.js`. `production_date` = tanggal mulai sesi dalam WIB, sama dengan `oee_shift`.

### Aturan angka

- Laporan hanya membaca shift yang **sudah dikunci** (`JOIN oee_shift`). Angka final ini yang membuat total produktivitas, Pareto, downtime, dan OEE saling cocok.
- KPI periode, per tanggal, dan per mesin dihitung ulang dari jumlah komponen `oee_shift` dengan `computeOee`, bukan rata-rata persentase.
- Drill-down = filter yang sama + `date`/`shiftId`/`machineId` batang yang diklik (`report.where.narrow`, irisan). Total di `meta` dihitung dengan query terpisah berfilter sama, jadi selalu sama dengan angka batang dan tetap benar di halaman mana pun.
- Fungsi window: `SUM() OVER (ORDER BY …)` untuk kumulatif Pareto, `LAG() OVER (PARTITION BY shift_session_id, state_log_id)` untuk CT aktual di drill-down Shoot (dihitung sebelum `LIMIT`).
- Breakdown OEE membandingkan KPI tersimpan dengan KPI yang dihitung ulang dari kejadian mentah; `consistent: false` bila selisihnya ≥ 0,0005.
- `OEE_TARGET` (bawaan 0,85) dikirim sebagai `summary.target`.

### Indeks

Migrasi terpisah `20261221000002-p10-report-indexes.cjs`: `idx_cycles_machine_date`, `idx_defects_machine_date`, `idx_downtime_machine_date`, `idx_downtime_session_time`. Drill-down Shoot satu mesin satu tanggal pada 750 ribu baris: Parallel Seq Scan 74,6 ms → Bitmap Index Scan 3,0 ms.

## Variabel lingkungan

Lihat `.env.example`. Yang perlu diperhatikan:

- `ACCESS_TOKEN_TTL`: materi P5 memakai `15m`. Dashboard pada branch integrasi mendukung refresh. Bawaan `8h` juga kompatibel dengan starter FE lama. Untuk menguji `TOKEN_EXPIRED`, isi `10s`.
- `CORS_ORIGIN`: daftar origin FE dipisah koma, untuk REST dan Socket.IO. Jangan `*`.
- `COOKIE_SECURE`: bila kosong, otomatis `true` saat `NODE_ENV=production` dan `false` selain itu.
- `OEE_CRON`: `off` mematikan cron OEE per jam. Cron hanya boleh berjalan di satu instance.
- `OEE_TARGET`: target OEE di kartu laporan, pecahan 0–1 (bawaan `0.85`).

## Rilis ke staging

1. Isi variabel lingkungan di host: `NODE_ENV=production`, `DATABASE_URL` (NeonDB: akhiri dengan `?sslmode=require`), `JWT_ACCESS_SECRET`, `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL_DAYS`, `CORS_ORIGIN`.
2. `npm run db:migrate` **sebelum** aplikasi baru menyala.
3. Seeder hanya sekali di awal: `npm run db:seed`. Basis data yang sudah di-seed di P5 cukup menjalankan `npm run db:seed:p6` untuk work order contoh P6.
4. Uji `GET /health` dan jalankan koleksi Postman dengan `baseUrl` staging.
5. Socket.IO memakai port yang sama. Bila ada proxy di depan aplikasi, pastikan WebSocket diteruskan (header `Upgrade` dan `Connection` untuk path `/socket.io/`); tanpa itu Socket.IO tetap jalan lewat long-polling, tetapi lebih berat.

Basis data yang sudah di-seed sebelum migrasi `…06`–`…09` mendapat nilai pengisi: NIK `TMP-<id>` untuk pengguna lama, dan nilai bawaan `causeGroup`/`action`/`standardMinutes` untuk baris yang bukan dari seeder. Admin perlu memeriksa dan menggantinya. Daftar `machine_items` diisi dari pasangan mesin–item di work order yang ada.

Migrasi P6 (`…16000001`–`…16000003`) mengisi `planned_ct_sec` WO lama dari CT item; `shift_id` WO lama dibiarkan kosong.

## Menyambungkan dengan FE

Lihat `docs/INTEGRASI-FE.md`. Ringkasnya: isi `VITE_API_URL=http://localhost:3000` di FE, dan tambahkan `TOKEN_EXPIRED` dan `USER_INACTIVE` ke `SESSION_ENDED` di `src/api/client.js`.

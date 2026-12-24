# Menyambungkan starter FE ke BE ini

Starter FE (`dashboard-starter`) sudah ditulis untuk BE dengan kontrak `docs/KONTRAK-API.md` di repo FE. BE ini mengikuti kontrak itu, ditambah refresh token dari modul P5.

## Langkah cepat

1. Jalankan BE: `npm run dev` (port 3000).
2. Di repo FE, isi `.env`: `VITE_API_URL=http://localhost:3000`, lalu `pnpm dev` (bukan `pnpm dev:all`, karena itu juga menyalakan API tiruan di port 3000).
3. Login dengan akun uji, kata sandi `password123`: `admin@contoh.id`, `supervisor@contoh.id`, `operator@contoh.id`, `display@contoh.id`.

Sejak P6, BE ini juga melayani rencana bulanan, aksi work order, sesi shift, dan Socket.IO `/production` (`join`, `shoot`). Sejak P7: event `state` (abnormality, break, dandori), `POST /shift-sessions/:id/defects` (input NG), dan `ng` + `totals` di ack `join` dan detail sesi untuk memulihkan Playground. Sejak P9: namespace `/andon` untuk layar Andon (bagian [Namespace `/andon`](#namespace-andon-p9) di bawah). Yang belum ada (P10): laporan; halaman Analitik masih butuh API tiruan.

Socket.IO tersambung langsung ke `VITE_API_URL` (tidak lewat proxy Vite), jadi origin FE harus ada di `CORS_ORIGIN` BE.

## Branch integrasi P02–P06

Dashboard `feat/p02-p06-integrated` sudah memakai refresh cookie, mengulang request saat token habis, serta memulihkan koneksi Socket.IO dengan token baru. Delapan halaman masterdata memakai field dan izin dari backend.

Untuk menjalankan refresh di staging, gunakan HTTPS dan sajikan FE dan API dari situs yang sama agar cookie `SameSite=Lax` ikut terkirim. Daftarkan origin FE di `CORS_ORIGIN`.

## Referensi untuk starter FE lama

| Hal | Kontrak FE | BE ini | Dampak ke FE |
| --- | --- | --- | --- |
| Respons login | `{ token, user }` | `{ token, accessToken, expiresIn, user }`; `token` dan `accessToken` berisi sama | Tidak ada |
| Umur token | 8 jam, tanpa refresh | Diatur `ACCESS_TOKEN_TTL` di `.env`. Bawaan `.env.example`: `8h` | Tidak ada selama 8h |
| Token habis | `401 TOKEN_INVALID` | `401 TOKEN_EXPIRED` (token rusak tetap `TOKEN_INVALID`) | **Perlu 1 baris**, lihat patch 1 |
| Refresh token | Tidak ada | Cookie httpOnly `refresh_token` + `POST /auth/refresh`, `/auth/logout` | Opsional, lihat patch 2 |
| CORS | Tanpa credentials | `credentials: true` untuk origin di `CORS_ORIGIN` | Tidak ada; request tanpa cookie tetap diterima |
| `GET /auth/me` | `permissions` (usulan) | Dikirim | FE memakai izin dari BE, bukan `config/permissions.js` |
| Izin tambahan | - | `workorder:read_all` (Admin, Supervisor), `user:read` (Admin) | Cadangan `config/permissions.js` di FE belum memuatnya; tidak masalah selama `/auth/me` dipakai |
| Pengguna dinonaktifkan | - | Request berikutnya `401 USER_INACTIVE` walau token belum habis | **Perlu 1 baris**, lihat patch 1 |
| Field masterdata baru | - | Pengguna `nik`; mesin `itemIds`; abnormality `causeGroup`; defect `action`; setup produksi `standardMinutes`. Semua wajib saat buat | Form FE untuk entitas ini perlu field tambahan |
| `GET /users` | `masterdata:read` | `user:read` (bawaan hanya Admin) | Menu Pengguna sebaiknya memakai `user:read` |
| 409 di form | Kode → field di halaman | Kode sama dengan `CONFLICT_FIELDS` tiap halaman | Tidak ada |
| `/roles` | Hanya dibaca | Bisa diubah Admin (`PATCH`), `409 ROLE_IN_USE` | Tidak ada |

| Work order (P6) | `planQty`, objek `machine`, `item` | Sama, ditambah `shift`, `shiftId`, `plannedCtSec`, `plannedDandoriMin`, `monthlyPlanId`, `statusReason`; detail berisi `history` | Materi FE P06 memakai `machineCode`, `partNumber`, `plannedQty`: petakan di `src/api/workOrders.js` |
| Sesi shift (P6) | `{ id, workOrderId, machineId, startedAt, finishedAt }` | Ditambah `operatorId`, `state`, `stateSince`, `output`, `workOrder` | Tidak ada |
| Ack `join` (P6–P7) | `{ ok: true }` | `{ ok: true, output, ng, state, since, totals }` | Tidak ada; dipakai memulihkan layar setelah muat ulang |
| Event `state` (P7) | Tabel transisi bertanda asumsi | Sama persis dengan tabel di `KONTRAK-API.md` FE; ack `{ ok: true, state, since }`; `INVALID_TRANSITION` membawa `details: { state, event }` | Tidak ada |
| Shoot terlambat (P7) | `LATE_EVENT` | Shoot yang waktunya jatuh di segmen RUNNING sebelumnya diterima; di luar segmen RUNNING → `MACHINE_NOT_RUNNING`. `LATE_EVENT` hanya untuk event `state` | Tidak ada |
| Input NG (P7) | `201 { data: { id, shiftSessionId, defectId, qty, note, createdAt } }` | Ditambah `occurredAt`, `ngTotal`, `defect`; `422 NG_EXCEEDS_ACTUAL` membawa `details: { actual, ng, maxQty }` | Tidak ada |
| `connect_error` socket (P6) | `UNAUTHENTICATED`, `FORBIDDEN` | Ditambah `TOKEN_EXPIRED`, `TOKEN_INVALID`, `USER_INACTIVE` | Perlakukan sama dengan `SESSION_ENDED` REST (patch 1, `src/realtime/socket.js`) |
| Rencana bulanan (P6) | - | `POST /monthly-plans/preview` dan `/commit` (multipart `file` + `month`), `422 PLAN_HAS_ERRORS` | Jangan set `Content-Type` manual; biarkan Axios mengatur dari `FormData` |

Kode 409 per entitas: `SHIFT_NAME_TAKEN`, `SHIFT_OVERLAP`, `MACHINE_CODE_TAKEN`, `ITEM_PART_NUMBER_TAKEN`, `ABNORMALITY_CODE_TAKEN`, `PRODUCTION_SETUP_CODE_TAKEN`, `DEFECT_CODE_TAKEN`, `USER_NIK_TAKEN`, `USER_EMAIL_TAKEN`, `ROLE_NAME_TAKEN`, `ROLE_IN_USE`.

## Patch 1 (wajib): token habis diarahkan ke login

Tanpa ini, setelah token habis FE menampilkan error di setiap halaman alih-alih kembali ke login.

`src/api/client.js` dan (sejak P6) `src/realtime/socket.js`

```js
// Sebelum
const SESSION_ENDED = ['UNAUTHENTICATED', 'TOKEN_INVALID']

// Sesudah
const SESSION_ENDED = ['UNAUTHENTICATED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'USER_INACTIVE']
```

Di `socket.js`, kode ini dibaca dari `err.message` pada `connect_error`.

`USER_INACTIVE` dikirim bila akun dinonaktifkan admin saat pengguna masih login.

Sudah diuji di peramban: dengan `ACCESS_TOKEN_TTL=5s`, setelah 5 detik FE pindah ke `/login?redirect=...` dan menampilkan "Sesi berakhir, silakan masuk lagi".

## Patch 2 (opsional, bila FE beralih ke alur P5)

Bila tim FE memutuskan memakai refresh token, `ACCESS_TOKEN_TTL` bisa diturunkan ke `15m`. Perubahan FE yang dibutuhkan (belum diuji di peramban):

`src/api/client.js`: refresh satu kali saat `TOKEN_EXPIRED`, lalu ulangi request.

```js
// Sebelum
const client = axios.create({
  baseURL: `${API_URL}/api/v1`,
  timeout: 15000
})

// Sesudah
const client = axios.create({
  baseURL: `${API_URL}/api/v1`,
  timeout: 15000,
  withCredentials: true // cookie refresh_token ikut ke /auth/refresh dan /auth/logout
})
```

```js
// Sebelum
client.interceptors.response.use(
  response => response,
  (error) => {
    const apiError = normalizeError(error)

// Sesudah
let refreshing = null

client.interceptors.response.use(
  response => response,
  async (error) => {
    const apiError = normalizeError(error)

    // Access token habis: refresh SATU kali untuk semua request yang gagal bersamaan.
    // Dua refresh paralel dengan cookie yang sama dibaca BE sebagai pencurian.
    const original = error.config
    if (apiError.code === 'TOKEN_EXPIRED' && original && !original._retry) {
      original._retry = true
      try {
        refreshing ??= client.post('/auth/refresh')
          .then(res => useAuthStore().setToken(res.data.data.accessToken))
          .finally(() => { refreshing = null })
        await refreshing
        original.headers.Authorization = `Bearer ${useAuthStore().token}`
        return client(original)
      } catch {
        handleExpiredSession()
        return Promise.reject(apiError)
      }
    }
```

Lalu di `src/stores/auth.js` tambahkan `setToken` ke objek yang dikembalikan store, dan panggil `authApi.logout()` (`POST /auth/logout`) di fungsi `logout`. Token tetap boleh di `localStorage` untuk layar kiosk; yang pindah ke cookie hanya refresh token.

Di produksi, cookie `SameSite=Lax` hanya terkirim bila FE dan API berada di situs yang sama. Tambahkan rewrite di `vercel.json` FE **sebelum** rewrite SPA:

```json
{ "source": "/api/(.*)", "destination": "https://<host-backend>/api/$1" }
```

dan isi `VITE_API_URL` dengan domain FE sendiri.

## Namespace `/andon` (P9)

Izin `andon:read` (Display, Supervisor, Admin). Akun tanpa izin ditolak di handshake: `connect_error` dengan `err.message === 'FORBIDDEN'`. Token habis: `TOKEN_EXPIRED`, sama dengan `/production`.

| Arah | Event | Isi |
| --- | --- | --- |
| klien → server | `andon:subscribe` | kode mesin (string), misalnya `'MC-01'`; huruf kecil diterima. Ack keadaan penuh, atau `{ ok: false, error: { code, message } }` dengan `MACHINE_NOT_FOUND`, `VALIDATION_ERROR`, `INTERNAL_ERROR` |
| server → klien | `andon:change` `type: 'cycle'` | `output`, `lastCtSec`, `occurredAt`, `serverTime` |
| server → klien | `andon:change` `type: 'state'` | `state`, `since`, `serverTime` (juga saat start/finish shift dan WO dibatalkan saat berjalan) |
| server → klien | `andon:change` `type: 'hourly'` | `rows` (bentuk sama dengan `hourly` keadaan penuh), `downtimeSec`, `planning`; dari cron 5 menit dan seketika setelah input NG |
| server → klien | `andon:change` `type: 'connection'` | `isConnected`: Playground mesin itu tersambung atau tidak |
| server → semua layar | `alert:line` | `machineCode`, `machineName`, `abnormalityCode`, `abnormalityName`, `since`, `serverTime` |

Setiap `andon:change` juga membawa `machineCode`. Satu socket melanggan satu mesin (room `andon:<kode>`): subscribe ke mesin lain mengeluarkan socket dari room sebelumnya.

Keadaan penuh (ack sukses):

```json
{
  "ok": true,
  "machine": { "code": "MC-01", "name": "Press 01", "line": "Line A" },
  "workOrder": { "number": "PROD-20261214-0003", "partNumber": "P-001", "partName": "Cover A", "plannedQty": 1200, "plannedCtSec": 12, "plannedDandoriMin": 30 },
  "output": 431,
  "lastCtSec": 12.4,
  "state": { "state": "STOP", "since": "2026-12-14T02:10:00.000Z", "abnormality": { "id": 1, "code": "AB-01", "name": "Mold bermasalah", "since": "2026-12-14T02:10:00.000Z" } },
  "isConnected": true,
  "downtimeSec": 900,
  "hourly": [
    { "hourStart": "2026-12-14T00:00:00.000Z", "planQty": 120, "actualQty": 90, "ngQty": 2,
      "setupSec": 0, "abnormalitySec": 360, "oee": 0.7333, "availability": 0.9, "performance": 0.8333,
      "quality": 0.9778, "insufficientData": false }
  ],
  "planning": {
    "teiji": "2026-12-14T08:00:00.000Z",
    "segments": [
      { "row": "daily", "start": "2026-12-14T00:00:00.000Z", "end": "2026-12-14T00:30:00.000Z", "kind": "setup" },
      { "row": "actual", "start": "2026-12-14T02:10:00.000Z", "kind": "abnormality" }
    ]
  },
  "serverTime": "2026-12-14T03:10:00.000Z"
}
```

Perbedaan dengan usulan di modul FE P09:

| Hal | Usulan FE | BE ini |
| --- | --- | --- |
| Ack sukses | keadaan penuh tanpa `ok` | ditambah `ok: true` (sama dengan ack `/production`). Pemeriksaan `res.ok === false` di FE tetap benar |
| `machine` | `{ code, name }` | ditambah `line` |
| `workOrder` | `number, partNumber, partName, plannedQty, plannedCtSec` | sama, ditambah `plannedDandoriMin`; `null` bila tidak ada sesi berjalan ("Mesin idle") |
| `state.abnormality` | `null` atau objek | `{ id, code, name, since }` saat `STOP`, selain itu `null` |
| `hourly[]` | `hourStart, planQty, actualQty, ngQty, oee` | sama, ditambah `setupSec` (dandori) dan `abnormalitySec` (line stop) dari modul BE P9, serta `availability`, `performance`, `quality`, `insufficientData`. Rasio pecahan 0–1. `insufficientData: true` = ada pembagi nol (misalnya jam tanpa Shoot), rasionya 0: tampilkan `-` |
| `hourly` change | `rows` | ditambah `downtimeSec` dan `planning`, agar total downtime dan segmen idle ikut segar. Terapkan bila ada |
| `alert:line` | `machineCode, abnormalityName` | ditambah `machineName`, `abnormalityCode`, `since` |
| Segmen `planning` | `{ row, start, end, kind }` | sama; segmen realisasi yang berjalan tidak punya `end`. `kind`: `production`, `setup`, `break`, `idle`, `abnormality` |

Cakupan angka adalah sesi shift yang sedang berjalan (satu WO di satu mesin). Semua KPI dihitung BE (`computeOee`); FE hanya memformat. Rumus, kamus aturan, dan aturan grafik Planning ada di README bagian P9.

Rencana per jam (`planQty`) = (detik kerja sesi di jam itu − break di jam itu) ÷ CT rencana, dibulatkan ke bawah, jadi jam pertama dan jam berjalan lebih kecil dari jam penuh. `downtimeSec` di keadaan penuh = abnormality + dandori + kelebihan break di atas jadwal shift.

## Laporan Production Analytics (P10)

Semua di `/api/v1/reports`, izin `analytics:read` (Supervisor, Admin). Kontrak lengkap di `/api/docs` (tag **Laporan**). Halaman FE di branch dashboard `feat/p10-production-analytics`.

Filter bersama di setiap laporan dan drill-down (kecuali breakdown):

| Parameter | Isi |
| --- | --- |
| `from`, `to` | wajib, `YYYY-MM-DD` tanggal produksi WIB, `from ≤ to`, maksimal 92 hari |
| `machineIds`, `shiftIds`, `itemIds` | id dipisah koma (`1,2`); kosong = semua |
| `groupBy` | `day` (bawaan) atau `shift`, hanya produktivitas |

Salah → `400 INVALID_FILTER`, `details` berisi isu per field (`path[0]` = nama parameter). Laporan menjawab `{ data, meta: { filter, generatedAt } }`; drill-down menjawab daftar berhalaman `{ data: [...], meta: { page, limit, total, … } }`.

| Laporan | Drill-down (filter sama + batang yang diklik) | Total meta = angka batang |
| --- | --- | --- |
| `GET /productivity` | `GET /productivity/cycles?date=&shiftId=&machineId=` | `meta.total` = `actual`, `meta.ngQty` = `ng` |
| `GET /defects` (Pareto) | `GET /defects/:defectId/logs` | `meta.totalQty` = `qty` |
| `GET /downtime` | `GET /downtime/events?type=ABNORMALITY\|SETUP\|BREAK&date=` | `meta.totalMin` = menit segmen |
| `GET /oee` | `GET /oee/sessions?date=&machineId=` → `GET /oee/sessions/:sessionId/breakdown` | `meta.total` = jumlah shift |

Aturan yang perlu diketahui FE:

- Rasio (`oee`, `availability`, `achievement`, `okRatio`, …) pecahan 0–1 empat desimal; format sekali di FE. **Pengecualian:** `cumulativePct` Pareto dalam persen 0–100 satu desimal.
- Laporan hanya membaca shift yang sudah finish (KPI terkunci, `oee_shift`). Shift yang sedang berjalan belum muncul; pantau di layar Andon.
- Parameter drill-down adalah irisan dengan filter: `date` di luar `from–to` atau `machineId` di luar `machineIds` menghasilkan daftar kosong, bukan diabaikan.
- Delta KPI OEE `null` bila periode sebelumnya (panjang sama, tepat sebelum `from`) tidak punya shift terkunci: jangan tampilkan panah.
- Breakdown `consistent: false` = data berubah setelah shift dikunci (misalnya NG ditambahkan langsung ke basis data). Tampilkan, jangan disembunyikan.
- Ekspor Excel dibuat di FE (SheetJS) dari data yang sudah dimuat; BE tidak punya endpoint ekspor.

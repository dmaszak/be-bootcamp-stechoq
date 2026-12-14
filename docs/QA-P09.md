# QA P9 · Layanan OEE, Kanal Realtime, dan Layar Andon

Kasus uji namespace `/andon` (BE) dan layar Andon (FE P09). Kolom "Otomatis" menunjuk tes yang sudah menjalankan kasus itu (`npm test`); sisanya diuji manual dengan dashboard branch `feat/p09-andon-realtime`: Playground (`/playground`) di satu jendela dan Andon (`/andon/MC-01?debug=1`, akun `display@contoh.id`) di jendela lain.

## Kasus uji wajib modul BE (P9 · Layanan OEE & Kanal Realtime)

| No | Kasus | Harapan | Otomatis |
| --- | --- | --- | --- |
| W1 | Dataset contoh satu shift (480 menit, break 60, abnormality 30, setup 20, CT 30 s, actual 650, NG 13, rencana 800) | A 88,1%, P 87,8%, Q 98,0%, OEE 75,8%, Efficiency 81,3%, sama dengan hitungan manual hingga 1 desimal persen; di fungsi murni dan di `oee_shift` setelah finish shift | `computeOee` + `layanan OEE dengan dataset contoh` |
| W2 | Abnormality 09.50–10.20 | 600 detik di jam 09, 1.200 detik di jam 10 (`sql/hourly.sql`, CTE `dt`) | `tests/p9.test.js` |
| W3 | Shift tanpa Shoot sama sekali | KPI 0 dengan `insufficientData`, tidak ada error | `tests/p9.test.js` |
| W4 | Hitung ulang sesi yang sudah terkunci | Ditolak `409 OEE_LOCKED` | `tests/p9.test.js` |
| W5 | Klien tersambung di tengah shift | Menerima keadaan penuh, lalu perubahan | `tests/p9.test.js` |
| W6 | 20 kali Shoot | Seluruh selisih `serverTime − occurredAt` di bawah 2 detik | `tests/p9.test.js` (juga manual F10) |

## Kasus uji BE lainnya

| No | Langkah | Harapan | Otomatis |
| --- | --- | --- | --- |
| 1 | Socket `/andon` dengan token Operator | `connect_error` `FORBIDDEN` | `tests/p9.test.js` |
| 2 | `andon:subscribe 'MC-99'` | `{ ok: false, error: { code: 'MACHINE_NOT_FOUND' } }` | `tests/p9.test.js` |
| 3 | Subscribe mesin tanpa sesi berjalan | `workOrder: null`, `state.state = IDLE`, `output: 0`, tabel dan grafik kosong | `tests/p9.test.js` |
| 4 | Start shift lewat REST | Layar menerima `state` `RUNNING`; keadaan penuh berikutnya memuat WO dan segmen `daily` + `actual` | `tests/p9.test.js` |
| 5 | Playground `join` lalu putus | `connection` `isConnected: true`, lalu `false` | `tests/p9.test.js` |
| 6 | Shoot ulang dengan `messageId` sama | Ack `duplicate: true`, tidak ada `cycle` baru di layar | `tests/p9.test.js` |
| 7 | `ABNORMALITY_START` di MC-02 | Layar MC-02: `state` `STOP`, keadaan penuh memuat nama abnormality; layar MC-01: `alert:line` | `tests/p9.test.js` |
| 8 | Input NG | `hourly` dikirim seketika dengan `ngQty` bertambah | `tests/p9.test.js` |
| 9 | Cron (`aggregateOnce`) | `oee_hourly` sesi berjalan terisi; layar menerima `hourly` dengan `downtimeSec` dan `planning` | `tests/p9.test.js` |
| 10 | Pindah subscribe MC-02 → MC-01 | Perubahan MC-02 tidak lagi sampai ke layar itu | `tests/p9.test.js` |
| 11 | Finish shift / batalkan WO yang berjalan | `state` `IDLE`; keadaan penuh `workOrder: null`; satu baris `oee_shift` | `tests/p9.test.js` |
| 12 | Dua shift di tanggal produksi yang sama (Pagi + Malam tanpa Shoot) | `oee_daily` dari jumlah komponen, bukan rata-rata OEE shift; shift 22:00 tetap bertanggal mulai | `tests/p9.test.js` |
| 13 | Jeda Running tanpa Shoot > 2 × CT | Segmen `idle` di baris `actual` grafik Planning | `grafik Planning` (fungsi murni) |

## Bukti di basis data

```sql
-- Tabel per jam sesi terakhir (cron 5 menit / finish shift)
SELECT hour_start AT TIME ZONE 'Asia/Jakarta' AS jam_wib, plan, actual, ng, setup_sec, abnormality_sec, break_sec, oee, insufficient_data
FROM oee_hourly WHERE shift_session_id = :id ORDER BY hour_start;

-- KPI final, terkunci
SELECT production_date, availability, performance, quality, oee, efficiency, insufficient_data, locked_at
FROM oee_shift WHERE shift_session_id = :id;

-- OEE harian dari komponen
SELECT production_date, shift_count, actual, ng, oee FROM oee_daily WHERE machine_id = 1 ORDER BY production_date DESC;
```

## Kasus uji layar Andon (modul FE P09)

| No | Kasus | Harapan | Hasil |
| --- | --- | --- | --- |
| F1 | Shoot di Playground, Andon terbuka di jendela lain | Output dan CT berubah tanpa muat ulang; latensi di pojok kanan bawah < 2 000 ms | |
| F2 | Matikan BE (`Ctrl+C`) | Banner kuning "Data tidak mutakhir" dengan jam pembaruan terakhir | |
| F3 | Nyalakan BE lagi | Layar berlangganan ulang dan pulih tanpa muat ulang | |
| F4 | Tutup tab Playground satu-satunya, tunggu 20 detik | Banner "Simulator terputus" (bukan banner kuning) | |
| F5 | Mulai abnormality di Playground | Status Stop dengan nama abnormality; banner merah di layar mesin lain selama 30 detik | |
| F6 | Buka `/andon/MC-01` dengan akun Operator | Diarahkan ke `/forbidden` | |
| F7 | Buka `/andon/MC-99` | Pesan "Mesin MC-99 tidak ditemukan" dari ack, bukan layar kosong | |
| F8 | Mode gelap | Grafik Planning ikut gelap, label terbaca | |
| F9 | Shift 22:00–06:00 (lihat di bawah) | Tabel KPI per jam berurutan 22 → 05, jam WIB | |
| F10 | 20 Shoot dengan `?debug=1` | 20 angka latensi < 2 000 ms dicatat di board (bukti DoD #02) | |

## Data shift malam (F9)

Shift `Malam` (22:00–06:00) sudah ada di seed. Buat WO untuk tanggal hari ini dengan shift Malam di MC-01, ajukan, setujui, lalu start shift dari Playground di antara 22:00 dan 06:00 WIB. Tabel KPI per jam selalu dimulai dari jam start shift (sesi), jadi start shift pukul 22:00 menghasilkan baris 22 → 05. Grafik Planning memakai jam shift (rencana dan `teiji`) bila start shift berada dalam 12 jam dari 22:00 WIB tanggal WO. `oee_shift.production_date` = tanggal mulai shift dalam WIB.

## Mengukur latensi (F10)

1. Buka Playground di satu jendela dan `/andon/MC-01?debug=1` di jendela lain.
2. Tekan Shoot 20 kali dengan jeda beberapa detik; catat angka latensi setiap kali.
3. Masukkan 20 angka, nilai terbesar, dan rata-ratanya ke board.
4. Ulangi dengan auto-shoot berjalan untuk melihat latensi saat beban lebih tinggi.

Angka ini dari `occurredAt` (jam tablet) sampai `serverTime` (jam server saat mengirim). Perjalanan server → layar belum tercakup; rekam layar Playground dan Andon berdampingan sekali untuk membandingkan secara manual.

## Postman (mode Socket.IO)

1. URL `http://localhost:3000/andon`, tab Settings → Handshake → `auth`: `{ "token": "<accessToken display@contoh.id>" }`.
2. Dengarkan event `andon:change` dan `alert:line`.
3. Kirim event `andon:subscribe` dengan argumen teks `MC-01` dan centang "Acknowledgement": jawaban berisi keadaan penuh.

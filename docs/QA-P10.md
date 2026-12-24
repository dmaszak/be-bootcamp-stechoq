# QA P10 · Laporan & Drill-down

Kasus uji laporan Production Analytics (BE) dan bukti kinerja indeks. Kolom "Otomatis" menunjuk tes di `tests/p10.test.js` (`npm test`). Data uji dibuat oleh generator yang sama dengan `npm run data:laporan` (`scripts/lib/dataLaporan.js`): 3 hari Agustus 2027, MC-01 dan MC-02, Pagi dan Malam, semua shift dikunci dengan `oeeService.lockShift`.

## Kasus uji wajib modul BE (P10 · Laporan & drill-down)

| No | Kasus | Harapan | Otomatis |
| --- | --- | --- | --- |
| W1 | `from` setelah `to` | `400 INVALID_FILTER`, `details[0].path = ['to']` | `filter laporan` |
| W2 | Rentang 120 hari | `400 INVALID_FILTER` (maksimal 92 hari) | `filter laporan` |
| W3 | Filter satu mesin | Hanya baris mesin itu; MC-01 + MC-02 = filter `1,2` | `produktivitas` |
| W4 | Pareto NG | Urut qty terbesar, kumulatif naik, baris terakhir `100.0` | `Pareto NG` |
| W5 | Menit downtime di grafik vs drill-down | Sama untuk ABNORMALITY, SETUP, BREAK pada tanggal yang sama | `downtime` |
| W6 | Breakdown OEE satu shift | `consistent: true`, tersimpan = dihitung ulang dari kejadian mentah | `OEE` |
| W7 | OEE periode dihitung manual dari komponen | Sama dengan KPI laporan (4 desimal) | `OEE` |

## Kasus uji BE lainnya

| No | Langkah | Harapan | Otomatis |
| --- | --- | --- | --- |
| 1 | Tanpa token / akun Operator | `401` / `403` | `filter laporan` |
| 2 | `from` kosong, `2027-02-30`, `machineIds=1,x`, `groupBy=week` | `400 INVALID_FILTER` | `filter laporan` |
| 3 | Konteks laporan di tabel fakta | `production_date` = tanggal mulai sesi (WIB), shift Malam ikut tanggal mulainya; sama di sesi, Shoot, `oee_shift` | `konteks laporan di tabel fakta` |
| 4 | `groupBy=shift` | Satu baris per tanggal + shift, `period` `2027-08-02 · Pagi` | `produktivitas` |
| 5 | Drill-down Shoot halaman 2 | `meta.total` = actual batang, `meta.ngQty` = NG batang, CT aktual terisi (LAG dihitung sebelum halaman dipotong) | `produktivitas` |
| 6 | Drill-down di luar filter (`machineIds=1&machineId=2`, tanggal di luar rentang) | Kosong, bukan diabaikan | `produktivitas` |
| 7 | Filter part | MC-01 berganti part per hari; `itemIds=2` hanya tanggal part itu | `produktivitas` |
| 8 | Total NG Pareto | = total NG produktivitas (sumber sama: shift terkunci) | `Pareto NG` |
| 9 | Drill-down Pareto | `meta.totalQty` = qty batang; `defectId` bukan angka → 400 | `Pareto NG` |
| 10 | Drill-down dandori | `targetSec` dari waktu standar, `overTargetSec = max(durasi − target, 0)`; abnormality keduanya `null`; `type` wajib | `downtime` |
| 11 | Periode sebelumnya kosong | Delta `null`, `previous` = rentang sebelumnya dengan panjang sama | `OEE` |
| 12 | Periode sebelumnya ada datanya | `oeeDelta` = OEE sekarang − OEE sebelumnya; peringkat 1 = OEE terendah | `OEE` |
| 13 | Breakdown sesi yang tidak ada / belum dikunci | `404 NOT_FOUND` | `OEE` |
| 14 | NG ditambahkan langsung ke basis data setelah shift dikunci | Breakdown `consistent: false`, `recomputed.quality < stored.quality` | `OEE` |

## Indeks: EXPLAIN ANALYZE sebelum dan sesudah

Diukur di basis data tes (bukan `andon_dev`) dengan 750.986 baris `production_cycles` (generator: 60 hari × MC-01/02/03 × 2 shift + data 30 hari), PostgreSQL 19, laptop pengembang. Perintah: `NODE_ENV=test npm run explain:laporan -- 2027-11-15 3` sebelum dan sesudah migrasi `20261221000002-p10-report-indexes.cjs`.

| Query | Sebelum | Sesudah |
| --- | --- | --- |
| Drill-down Shoot (satu mesin, satu tanggal, 8.653 baris) | Parallel Seq Scan, 247.444 baris dibuang per worker, **74,6 ms** | Bitmap Index Scan `idx_cycles_machine_date`, **3,0 ms** |
| Drill-down NG (`defect_logs`) | Seq Scan, 1.281 baris dibuang, 0,09 ms | Bitmap Index Scan `idx_defects_machine_date`, 0,04 ms |
| Drill-down downtime (`downtime_logs`) | Seq Scan, 1.697 baris dibuang, 0,18 ms | Bitmap Index Scan `idx_downtime_machine_date`, 0,04 ms |

Potongan rencana `production_cycles`:

```
-- sebelum
->  Parallel Seq Scan on production_cycles c  (actual time=39.634..52.427 rows=2884.33 loops=3)
      Filter: ((production_date >= '2027-11-15') AND (production_date <= '2027-11-15') AND (machine_id = 3))
      Rows Removed by Filter: 247444
Execution Time: 74.551 ms

-- sesudah
->  Bitmap Heap Scan on production_cycles c  (actual time=0.179..1.075 rows=8653.00 loops=1)
      ->  Bitmap Index Scan on idx_cycles_machine_date  (actual time=0.157..0.157 rows=8653.00 loops=1)
            Index Cond: ((machine_id = 3) AND (production_date >= '2027-11-15') AND (production_date <= '2027-11-15'))
Execution Time: 3.003 ms
```

`defect_logs` dan `downtime_logs` kecil (ribuan baris), jadi selisihnya belum terasa; indeksnya disiapkan untuk data berbulan-bulan. Pada tabel sangat kecil PostgreSQL tetap memilih Seq Scan walau indeks ada, dan itu benar.

Migrasi konteks `20261221000001-p10-report-context.cjs` juga diuji naik-turun pada data yang sama: `db:migrate:undo` dua kali lalu `db:migrate` mengisi ulang 750.986 baris dalam 24 detik, 0 baris berbeda dari sesi dan work order asalnya.

## Bukti di basis data

```sql
-- Konteks laporan sama di sesi dan Shoot (harus 0)
SELECT COUNT(*) FROM production_cycles c JOIN shift_sessions ss ON ss.id = c.shift_session_id
WHERE c.production_date <> ss.production_date OR c.machine_id <> ss.machine_id OR c.item_id <> ss.item_id;

-- Pareto dengan fungsi window (bentuk sama dengan report.repository.defectPareto)
WITH per_defect AS (
  SELECT d.defect_id, SUM(d.qty) AS qty FROM defect_logs d
  JOIN oee_shift o ON o.shift_session_id = d.shift_session_id
  WHERE d.production_date BETWEEN '2026-12-14' AND '2026-12-20' GROUP BY d.defect_id)
SELECT df.code, p.qty,
       ROUND(100.0 * SUM(p.qty) OVER (ORDER BY p.qty DESC, df.code ROWS UNBOUNDED PRECEDING) / SUM(p.qty) OVER (), 1) AS cumulative_pct
FROM per_defect p JOIN defects df ON df.id = p.defect_id ORDER BY p.qty DESC, df.code;
```

## Uji manual bersama FE

Jalankan `npm run data:laporan` (7 hari sampai kemarin, WO `DEMO-…`), login `supervisor@contoh.id`, buka dashboard branch `feat/p10-production-analytics` → menu Analitik. Klik batang/titik di keempat halaman: jumlah baris dan total di slideover harus sama dengan angka batangnya; ubah filter lalu muat ulang halaman: filter tetap (dari URL).

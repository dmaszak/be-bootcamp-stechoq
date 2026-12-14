-- Agregasi per jam satu sesi shift (P9), untuk tabel KPI per jam Andon (4.7)
-- dan tabel oee_hourly. Satu baris = satu jam yang dicakup sesi.
--
--   :sessionId  id shift_sessions
--   :now        batas akhir sesi yang masih berjalan dan jeda yang masih
--               terbuka (dikirim dari kode agar bisa diuji; di psql: now())
--
-- Downtime yang melintasi batas jam dipotong dengan LEAST/GREATEST: abnormality
-- 09.50–10.20 menyumbang 600 detik ke jam 09 dan 1.200 detik ke jam 10.
--
-- Rencana per jam = (detik kerja di jam itu − break di jam itu) ÷ CT rencana,
-- dibulatkan ke bawah. Masterdata shift hanya menyimpan durasi break, bukan
-- jamnya, jadi break per jam diambil dari log break yang benar-benar terjadi.
--
-- Batas jam UTC sama dengan batas jam WIB (selisih tepat 7 jam). Label jam
-- untuk tampilan: hour_start AT TIME ZONE 'Asia/Jakarta'.
WITH s AS (
  SELECT ss.id, ss.started_at,
         COALESCE(ss.finished_at, CAST(:now AS timestamptz)) AS ended_at,
         wo.planned_ct_sec
  FROM shift_sessions ss JOIN work_orders wo ON wo.id = ss.work_order_id
  WHERE ss.id = :sessionId
),
hours AS (
  SELECT h AS hour_start, h + interval '1 hour' AS hour_end
  FROM s, generate_series(date_trunc('hour', s.started_at), s.ended_at, interval '1 hour') AS h
  -- Sesi yang berakhir tepat di awal jam tidak mendapat baris kosong untuk jam itu
  WHERE h < s.ended_at OR h = date_trunc('hour', s.started_at)
),
cyc AS (
  SELECT date_trunc('hour', occurred_at) AS hour_start, COUNT(*) AS actual
  FROM production_cycles WHERE shift_session_id = :sessionId GROUP BY 1
),
ng AS (
  SELECT date_trunc('hour', occurred_at) AS hour_start, SUM(qty) AS ng
  FROM defect_logs WHERE shift_session_id = :sessionId GROUP BY 1
),
dt AS ( -- downtime dipotong per jam, satu baris per jam
  SELECT h.hour_start,
         SUM(x.sec) FILTER (WHERE x.type = 'SETUP')       AS setup_sec,
         SUM(x.sec) FILTER (WHERE x.type = 'ABNORMALITY') AS abnormality_sec,
         SUM(x.sec) FILTER (WHERE x.type = 'BREAK')       AS break_sec
  FROM hours h
  CROSS JOIN s
  JOIN downtime_logs d ON d.shift_session_id = s.id
   AND d.started_at < h.hour_end AND COALESCE(d.ended_at, s.ended_at) > h.hour_start
  CROSS JOIN LATERAL (
    SELECT d.type,
           EXTRACT(EPOCH FROM LEAST(COALESCE(d.ended_at, s.ended_at), h.hour_end)
                            - GREATEST(d.started_at, h.hour_start)) AS sec
  ) x
  GROUP BY h.hour_start
),
w AS ( -- detik sesi di tiap jam
  SELECT h.hour_start,
         GREATEST(EXTRACT(EPOCH FROM LEAST(h.hour_end, s.ended_at) - GREATEST(h.hour_start, s.started_at)), 0) AS work_sec
  FROM hours h CROSS JOIN s
)
SELECT h.hour_start,
       w.work_sec,
       COALESCE(o.actual, 0)::int            AS actual,
       COALESCE(n.ng, 0)::int                AS ng,
       COALESCE(dt.setup_sec, 0)             AS setup_sec,
       COALESCE(dt.abnormality_sec, 0)       AS abnormality_sec,
       COALESCE(dt.break_sec, 0)             AS break_sec,
       COALESCE(FLOOR(GREATEST(w.work_sec - COALESCE(dt.break_sec, 0), 0)
                      / NULLIF(s.planned_ct_sec, 0)), 0)::int AS plan
FROM hours h
CROSS JOIN s
JOIN w ON w.hour_start = h.hour_start
LEFT JOIN cyc o ON o.hour_start = h.hour_start
LEFT JOIN ng  n ON n.hour_start = h.hour_start
LEFT JOIN dt    ON dt.hour_start = h.hour_start
ORDER BY h.hour_start;

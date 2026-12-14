// Rumus OEE (P9), fungsi murni: tanpa basis data, hanya angka masuk dan
// angka keluar. Satu-satunya tempat rumus ini ditulis; dipakai tabel KPI per
// jam (cron dan layar Andon), penguncian KPI saat finish shift, dan OEE harian.
//
//   Waktu tersedia = durasi shift − break terjadwal
//   Waktu operasi  = waktu tersedia − total downtime
//   Availability   = waktu operasi ÷ waktu tersedia
//   Performance    = (CT rencana × total actual) ÷ waktu operasi
//   Quality        = (total actual − total NG) ÷ total actual
//   OEE            = Availability × Performance × Quality
//   Efficiency     = output aktual ÷ output rencana
//
// Kamus aturan:
//   Break        terjadwal mengurangi waktu tersedia; kelebihan di atas jadwal
//                menjadi planned downtime
//   Abnormality  unplanned downtime, mengurangi waktu operasi
//   Setup        planned downtime, mengurangi waktu operasi
//   Idle         tidak mengurangi Availability; tercermin sebagai Performance
//                rendah (lihat services/planning.js untuk grafik)
//   NG           seluruh NG (rework maupun scrap) mengurangi Quality
//   Pembagi nol  komponen bernilai 0 dan insufficientData = true

const ratio = (a, b) => (b > 0 ? a / b : 0);

export function computeOee({
  shiftSec, scheduledBreakSec, actualBreakSec, abnormalitySec, setupSec,
  plannedCtSec, actual, ng, planQty,
}) {
  const breakOverrunSec = Math.max(actualBreakSec - scheduledBreakSec, 0); // kelebihan break = planned downtime
  const availableSec = shiftSec - scheduledBreakSec;
  const downtimeSec = abnormalitySec + setupSec + breakOverrunSec;
  const operatingSec = Math.max(availableSec - downtimeSec, 0);

  const availability = ratio(operatingSec, availableSec);
  const performance = ratio(plannedCtSec * actual, operatingSec);
  const quality = ratio(actual - ng, actual);

  return {
    availableSec, downtimeSec, operatingSec,
    availability, performance, quality,
    oee: availability * performance * quality,
    efficiency: ratio(actual, planQty),
    insufficientData: availableSec <= 0 || operatingSec <= 0 || actual === 0,
  };
}

/** Pecahan empat angka di belakang koma, untuk disimpan dan dikirim. */
export const round4 = (value) => Math.round(value * 10_000) / 10_000;

/**
 * KPI satu jam dari baris query per jam (repositories/sql/hourly.sql).
 * Break di jam itu diambil dari log break yang benar-benar terjadi
 * (masterdata shift hanya menyimpan durasinya, bukan jamnya), jadi break
 * terjadwal = break terjadi dan tidak ada kelebihan.
 */
export function hourlyOee(row, plannedCtSec) {
  return computeOee({
    shiftSec: row.workSec,
    scheduledBreakSec: row.breakSec,
    actualBreakSec: row.breakSec,
    abnormalitySec: row.abnormalitySec,
    setupSec: row.setupSec,
    plannedCtSec,
    actual: row.actual,
    ng: row.ng,
    planQty: row.plan,
  });
}

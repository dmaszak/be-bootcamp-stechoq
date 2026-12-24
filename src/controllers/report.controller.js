import * as reportService from '../services/report.service.js';
import { sendSuccess } from '../utils/helpers.js';

// Laporan: data + meta { filter, generatedAt } agar FE (dan ekspor Excel)
// tahu persis filter apa yang menghasilkan angka itu.
const reportMeta = (req) => ({ filter: req.reportFilter, generatedAt: new Date().toISOString() });

const report = (fn) => async (req, res) => {
  sendSuccess(res, await fn(req.reportFilter), { meta: reportMeta(req) });
};

// Drill-down: daftar berhalaman, meta { page, limit, total, … }
const drill = (fn) => async (req, res) => {
  const { rows, meta } = await fn(req);
  sendSuccess(res, rows, { meta });
};

export const productivity = report(reportService.productivity);
export const defects = report(reportService.defects);
export const downtime = report(reportService.downtime);
export const oee = report(reportService.oee);

export const productivityCycles = drill((req) => reportService.productivityCycles(req.reportFilter, req.query));
export const defectLogs = drill((req) => reportService.defectLogs(req.reportFilter, req.params.defectId, req.query));
export const downtimeEvents = drill((req) => reportService.downtimeEvents(req.reportFilter, req.query));
export const oeeSessions = drill((req) => reportService.oeeSessions(req.reportFilter, req.query));

export async function oeeBreakdown(req, res) {
  sendSuccess(res, await reportService.oeeBreakdown(req.params.sessionId));
}

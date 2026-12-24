import { Router } from 'express';
import * as c from '../controllers/report.controller.js';
import authenticate from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import reportFilter from '../middleware/reportFilter.js';
import { asyncHandler } from '../utils/helpers.js';

// Laporan Production Analytics (P10). Semua butuh analytics:read; semua
// kecuali breakdown memakai filter bersama (?from&to&machineIds&shiftIds&itemIds).
const router = Router();
const canRead = [authenticate, authorize('analytics:read')];
const filtered = [...canRead, reportFilter];

router.get('/productivity', ...filtered, asyncHandler(c.productivity));
router.get('/productivity/cycles', ...filtered, asyncHandler(c.productivityCycles));
router.get('/defects', ...filtered, asyncHandler(c.defects));
router.get('/defects/:defectId/logs', ...filtered, asyncHandler(c.defectLogs));
router.get('/downtime', ...filtered, asyncHandler(c.downtime));
router.get('/downtime/events', ...filtered, asyncHandler(c.downtimeEvents));
router.get('/oee', ...filtered, asyncHandler(c.oee));
router.get('/oee/sessions', ...filtered, asyncHandler(c.oeeSessions));
// Satu shift terkunci; tidak butuh filter tanggal
router.get('/oee/sessions/:sessionId/breakdown', ...canRead, asyncHandler(c.oeeBreakdown));

export default router;

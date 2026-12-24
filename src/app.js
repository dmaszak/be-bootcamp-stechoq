import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';
import config from './config/env.js';
import authRoutes from './routes/auth.routes.js';
import masterdataRoutes from './routes/masterdata.routes.js';
import workOrderRoutes from './routes/workOrder.routes.js';
import monthlyPlanRoutes from './routes/monthlyPlan.routes.js';
import shiftSessionRoutes from './routes/shiftSession.routes.js';
import reportRoutes from './routes/report.routes.js';
import { notFound, errorHandler } from './middleware/errorHandler.js';

// Aplikasi dibuat di berkas terpisah dari server.js agar bisa dipakai tes
// (supertest) tanpa membuka port.
const app = express();

app.use(cors({
  // Daftar origin FE dari CORS_ORIGIN. Peramban menolak '*' bila credentials aktif.
  origin: config.corsOrigins,
  // Diperlukan agar cookie refresh_token ikut pada /auth/refresh dan /logout.
  // Request biasa tanpa cookie (starter FE saat ini) tetap diizinkan.
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

app.get('/health', (req, res) => res.json({ data: { status: 'ok', time: new Date().toISOString() } }));

const spec = YAML.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'openapi.yaml'), 'utf8'));
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(spec));

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1', masterdataRoutes);
app.use('/api/v1/work-orders', workOrderRoutes);
app.use('/api/v1/monthly-plans', monthlyPlanRoutes);
app.use('/api/v1/shift-sessions', shiftSessionRoutes);

// Harus paling akhir agar menangkap route yang tidak ada dan semua error
app.use(notFound);
app.use(errorHandler);

export default app;

import 'dotenv/config';

// Semua variabel lingkungan dibaca di satu tempat. Bila ada yang wajib
// belum diisi, server berhenti saat menyala, bukan saat request pertama.
const env = process.env.NODE_ENV ?? 'development';
const isTest = env === 'test';
const databaseUrl = isTest ? process.env.DATABASE_URL_TEST : process.env.DATABASE_URL;

const required = {
  [isTest ? 'DATABASE_URL_TEST' : 'DATABASE_URL']: databaseUrl,
  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
};
const missing = Object.entries(required).filter(([, value]) => !value).map(([key]) => key);
if (missing.length > 0) {
  throw new Error(`Variabel lingkungan belum diisi: ${missing.join(', ')}`);
}

const config = {
  env,
  port: Number(process.env.PORT) || 3000,
  databaseUrl,
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET,
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS) || 7,
  // Bawaan: Secure di produksi/staging (HTTPS), tidak di laptop (http://localhost).
  // COOKIE_SECURE=true|false menimpa bawaan ini.
  cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : env === 'production',
  // CORS dengan credentials wajib menyebut origin satu per satu; '*' ditolak peramban
  corsOrigins: (process.env.CORS_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  // Cron agregasi OEE per jam (P9). Hanya boleh berjalan di satu instance:
  // OEE_CRON=off di instance lain
  oeeCron: process.env.OEE_CRON !== 'off',
  // Target OEE di kartu laporan (P10), pecahan 0–1. Bawaan 0,85 (kelas dunia)
  oeeTarget: Number(process.env.OEE_TARGET) || 0.85,
};

export default config;

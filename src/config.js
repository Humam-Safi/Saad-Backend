import 'dotenv/config';

function required(name, devFallback) {
  const value = process.env[name] || (isProd ? undefined : devFallback);
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';

export const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

export const config = {
  env,
  isProd,
  isTest: env === 'test',
  port: Number(process.env.PORT || 4000),

  // Postgres connection string. Empty outside production = embedded PGlite database (nothing to install).
  databaseUrl: process.env.DATABASE_URL || '',
  pgliteDir: process.env.PGLITE_DIR ?? (env === 'test' ? '' : './.data/pglite'), // '' = in memory

  jwt: {
    accessSecret: required('JWT_ACCESS_SECRET', 'dev-access-secret-change-me'),
    accessTtl: process.env.JWT_ACCESS_TTL || '1h',
    refreshTtlDays: Number(process.env.JWT_REFRESH_TTL_DAYS || 30),
  },

  // First admin, created on start when the database has no admin yet.
  admin: {
    email: (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
    password: process.env.ADMIN_PASSWORD || '',
    name: process.env.ADMIN_NAME || 'Admin',
  },

  // Comma separated list of allowed origins, or * for any.
  corsOrigins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),

  cloudinaryUrl: process.env.CLOUDINARY_URL || '',
  cloudinaryFolder: process.env.CLOUDINARY_FOLDER || 'saad',
  // Used to build absolute URLs for locally stored images (development only).
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),

  publicCacheTtlSec: Number(process.env.PUBLIC_CACHE_TTL || 21600),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 8),
  lowStockThreshold: Number(process.env.LOW_STOCK_THRESHOLD || 3),
  maxCartQuantity: Number(process.env.MAX_CART_QUANTITY || 20),
};

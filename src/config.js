import 'dotenv/config';

function required(name, devFallback) {
  const value = process.env[name] || (isProd ? undefined : devFallback);
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';
// Vercel and similar hosts run the app as short-lived functions (several instances, read-only disk).
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

export const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

export const config = {
  env,
  isProd,
  isTest: env === 'test',
  isServerless,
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

  // In-memory cache is per instance; on serverless keep it short so every instance sees changes quickly.
  publicCacheTtlSec: Number(process.env.PUBLIC_CACHE_TTL || (isServerless ? 30 : 21600)),
  // Vercel functions accept request bodies up to 4.5 MB.
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB || (isServerless ? 4 : 8)),
  lowStockThreshold: Number(process.env.LOW_STOCK_THRESHOLD || 3),
  maxCartQuantity: Number(process.env.MAX_CART_QUANTITY || 20),
};

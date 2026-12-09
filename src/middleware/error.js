import multer from 'multer';
import { HttpError } from '../lib/errors.js';
import { config } from '../config.js';

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'ROUTE_NOT_FOUND', message: `المسار غير موجود: ${req.method} ${req.path}` } });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? `حجم الصورة أكبر من ${config.maxUploadMb}MB` : 'خطأ في رفع الملف';
    return res.status(400).json({ error: { code: err.code, message } });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'صيغة JSON غير صحيحة' } });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'حجم الطلب كبير جداً' } });
  }
  // Postgres constraint errors that slipped past validation
  if (err?.code === '23505') {
    return res.status(409).json({ error: { code: 'DUPLICATE', message: 'القيمة موجودة مسبقاً' } });
  }
  if (err?.code === '23503') {
    return res.status(409).json({ error: { code: 'IN_USE', message: 'لا يمكن تنفيذ العملية لأن العنصر مرتبط ببيانات أخرى' } });
  }
  if (err?.code === '23514' || err?.code === '22P02') {
    return res.status(400).json({ error: { code: 'INVALID_VALUE', message: 'قيمة غير صالحة' } });
  }

  console.error('[error]', req.method, req.originalUrl, err);
  res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'حدث خطأ في الخادم', ...(config.isProd ? {} : { debug: err?.message }) },
  });
}

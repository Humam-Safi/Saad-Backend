import multer from 'multer';
import { config } from '../config.js';
import { badRequest } from '../lib/errors.js';

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/** Single image in the multipart field "image". */
export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.has(file.mimetype)) return cb(badRequest('نوع الملف غير مدعوم. المسموح: JPG, PNG, WEBP, GIF, AVIF', null, 'INVALID_FILE_TYPE'));
    cb(null, true);
  },
}).single('image');

export function requireFile(req) {
  if (!req.file) throw badRequest('أرسل صورة في الحقل image بصيغة multipart/form-data', null, 'FILE_REQUIRED');
  return req.file;
}

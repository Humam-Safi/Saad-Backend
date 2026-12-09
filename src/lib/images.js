import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { v2 as cloudinary } from 'cloudinary';
import { config } from '../config.js';
import { HttpError } from './errors.js';

export const LOCAL_UPLOAD_DIR = path.resolve('uploads');
const useCloudinary = Boolean(config.cloudinaryUrl);

if (useCloudinary) {
  // The SDK reads CLOUDINARY_URL from the environment; force https URLs.
  cloudinary.config({ secure: true });
}

export const storageKind = useCloudinary ? 'cloudinary' : 'local';

/** Stores an uploaded image buffer. Returns { url, public_id }. */
export async function saveImage(buffer, { folder = 'products', mimetype = 'image/jpeg' } = {}) {
  if (useCloudinary) {
    return new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: `${config.cloudinaryFolder}/${folder}`,
          resource_type: 'image',
          // Keep originals reasonable: max 2000px wide, auto quality.
          transformation: [{ width: 2000, crop: 'limit', quality: 'auto' }],
        },
        (err, result) => (err ? reject(err) : resolve({ url: result.secure_url, public_id: result.public_id })),
      );
      stream.end(buffer);
    });
  }

  // Local storage: development only (free hosting disks are wiped on restart, serverless disks are read-only).
  if (config.isProd || config.isServerless) {
    throw new HttpError(503, 'IMAGE_STORAGE_NOT_CONFIGURED', 'رفع الصور غير مفعّل: أضف CLOUDINARY_URL في إعدادات الاستضافة');
  }
  const ext = { 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[mimetype] || '.jpg';
  const name = `${crypto.randomUUID()}${ext}`;
  const dir = path.join(LOCAL_UPLOAD_DIR, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), buffer);
  return { url: `${config.publicBaseUrl}/uploads/${folder}/${name}`, public_id: `local:${folder}/${name}` };
}

export async function deleteImage(publicId) {
  if (!publicId) return;
  try {
    if (publicId.startsWith('local:')) {
      await unlink(path.join(LOCAL_UPLOAD_DIR, publicId.slice('local:'.length)));
    } else if (useCloudinary) {
      await cloudinary.uploader.destroy(publicId);
    }
  } catch (err) {
    console.error('[images] delete failed', publicId, err.message);
  }
}

/** Ready-made sizes for the front end. Cloudinary resizes and converts to WebP/AVIF on the fly. */
export function imageVariants(url) {
  if (!url) return null;
  if (!url.includes('/res.cloudinary.com/') || !url.includes('/upload/')) {
    return { original: url, thumb: url, medium: url, large: url };
  }
  const at = (t) => url.replace('/upload/', `/upload/${t}/`);
  return {
    original: url,
    thumb: at('c_fill,w_400,h_500,g_auto,f_auto,q_auto'),
    medium: at('c_limit,w_800,f_auto,q_auto'),
    large: at('c_limit,w_1400,f_auto,q_auto'),
  };
}

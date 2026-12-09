import { z } from 'zod';
import { badRequest } from './errors.js';

export { z };

/** Parse `data` with a zod schema or throw a 400 with field errors. */
export function parse(schema, data) {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    const fields = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      if (!fields[key]) fields[key] = issue.message;
    }
    throw badRequest('البيانات المرسلة غير صحيحة', fields, 'VALIDATION_ERROR');
  }
  return result.data;
}

// Reusable field schemas
export const uuid = z.string().uuid('معرّف غير صالح');
export const money = z.coerce.number({ invalid_type_error: 'يجب أن يكون رقماً' }).finite().min(0, 'لا يمكن أن يكون سالباً').max(1e12);
export const optionalText = (max = 5000) =>
  z.preprocess((v) => (v === '' ? null : v), z.string().trim().max(max).nullable().optional());
export const requiredText = (max = 200) => z.string({ required_error: 'حقل مطلوب' }).trim().min(1, 'حقل مطلوب').max(max);
export const email = z.string({ required_error: 'حقل مطلوب' }).trim().toLowerCase().email('بريد إلكتروني غير صالح');
export const password = z.string({ required_error: 'حقل مطلوب' }).min(8, 'كلمة السر 8 محارف على الأقل').max(128);
export const phone = z.string().trim().min(6, 'رقم موبايل غير صالح').max(20).regex(/^[+0-9\s-]+$/, 'رقم موبايل غير صالح');
export const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
export const dateLike = z.coerce.date({ invalid_type_error: 'تاريخ غير صالح' });

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message = 'طلب غير صالح', details, code = 'BAD_REQUEST') =>
  new HttpError(400, code, message, details);
export const unauthorized = (message = 'يجب تسجيل الدخول', code = 'UNAUTHORIZED') =>
  new HttpError(401, code, message);
export const forbidden = (message = 'ليس لديك صلاحية لهذا الإجراء', code = 'FORBIDDEN') =>
  new HttpError(403, code, message);
export const notFound = (message = 'العنصر غير موجود', code = 'NOT_FOUND') => new HttpError(404, code, message);
export const conflict = (message, code = 'CONFLICT', details) => new HttpError(409, code, message, details);

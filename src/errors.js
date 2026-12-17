export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message) => new AppError(400, 'BAD_INPUT', message);
export const forbidden = (message = '권한이 없습니다.') => new AppError(403, 'FORBIDDEN', message);
export const notFound = () => new AppError(404, 'NOT_FOUND', '견적을 찾을 수 없습니다.');
export const conflict = (message) => new AppError(409, 'INVALID_STATE', message);

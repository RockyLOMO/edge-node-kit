/**
 * 统一的接口错误：每个错误都有稳定的错误码、HTTP 状态和给家长看的中文说明。
 */
import type { ApiErrorCode } from '../../shared/protocol.ts';

export class AppError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ApiErrorCode, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const authRequired = (): AppError => new AppError('AUTH_REQUIRED', 401, '请先登录账号');
export const sessionRevoked = (): AppError => new AppError('SESSION_REVOKED', 401, '这台设备的登录已被注销或已失效，请重新登录');
export const characterKicked = (): AppError => new AppError('CHARACTER_KICKED', 409, '这个角色已在另一台设备上打开，请返回角色选择页');
export const notFound = (message = '找不到这个内容'): AppError => new AppError('NOT_FOUND', 404, message);
export const validationFailed = (message = '提交的内容不正确'): AppError => new AppError('VALIDATION_FAILED', 400, message);

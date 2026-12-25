/** 补充进度意图的拒绝错误：调用方在事务失败时整体回滚。 */
export class ProgressIntentError extends Error {
  readonly code: string;
  readonly detail?: Record<string, unknown>;

  constructor(code: string, message?: string, detail?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'ProgressIntentError';
    this.code = code;
    this.detail = detail;
  }
}

export const UNVERIFIABLE_INTENT = 'UNVERIFIABLE_INTENT';
export const INVALID_ACTION = 'INVALID_ACTION';
export const INVALID_SAVE = 'INVALID_SAVE';
export const UNSUPPORTED_EVENT = 'UNSUPPORTED_EVENT';

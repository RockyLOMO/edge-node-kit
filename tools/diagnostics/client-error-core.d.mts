export interface FrameLimits {
  maxFrames?: number;
  fileRe?: RegExp;
  posMax?: number;
}
export interface ClientErrorFrameShape {
  file: string;
  line: number;
  column: number;
}
export interface LimiterOptions {
  maxKeys?: number;
  globalPerMin?: number;
  perUserPerMin?: number;
  perIpPerMin?: number;
}
export interface ClientErrorLimiterShape {
  hit(userId: string | null, ip: string, realNowMs: number): boolean;
}
export const DEFAULT_FRAME_LIMITS: Required<FrameLimits>;
export const DEFAULT_LIMITER_LIMITS: Required<LimiterOptions>;
export function validFramePos(v: unknown, posMax?: number): boolean;
export function sanitizeStackFrames(frames: unknown, limits?: FrameLimits): ClientErrorFrameShape[];
export function extractStackFrames(err: unknown, origin: string, limits?: FrameLimits): ClientErrorFrameShape[];
export function createClientErrorLimiter(opts?: LimiterOptions): ClientErrorLimiterShape;

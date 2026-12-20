/** Ошибка API в удобной форме: код для логики, requestId — чтобы найти строку в логах сервера. */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId: string,
    public readonly details?: unknown,
    public readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const isApiError = (err: unknown, code?: string): err is ApiError =>
  err instanceof ApiError && (code === undefined || err.code === code);

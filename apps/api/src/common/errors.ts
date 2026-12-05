import { HttpException, HttpStatus } from '@nestjs/common';

/** Fixed {code, message} error bodies; never echo input (EXP-8, PRIV-1). */
export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    public readonly code: string,
    message: string,
    public readonly retryAfterS?: number,
  ) {
    super({ code, message }, status);
  }
}

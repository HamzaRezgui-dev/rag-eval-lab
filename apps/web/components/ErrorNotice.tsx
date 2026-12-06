import { ApiError } from '@/lib/api';

/** Error banner. Retryable errors (busy, model loading, rate limit, db timeout) get a
 * retry button; the message already carries Retry-After when api sent one. */
export function ErrorNotice({
  error,
  onRetry,
  testId = 'error',
}: {
  error: unknown;
  onRetry?: () => void;
  testId?: string;
}) {
  const message = error instanceof Error ? error.message : String(error);
  const retryable = error instanceof ApiError && error.retryable;
  return (
    <div className="error" role="alert" data-testid={testId}>
      <span>{message}</span>
      {retryable && onRetry && (
        <button type="button" className="retry" onClick={onRetry} data-testid="retry">
          Retry
        </button>
      )}
    </div>
  );
}

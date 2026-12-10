export class HttpError extends Error {
  constructor(readonly status: number, readonly body?: unknown) {
    super(status === 0 ? "ctxlayer request failed (network)" : `ctxlayer request failed (${status})`);
    this.name = "HttpError";
  }
}

/** A 409 on this job's own save id. The stored row's local_id lets the job continue. */
export function localIdFromSaveConflict(error: unknown): number | null {
  if (!(error instanceof HttpError) || error.status !== 409 || !error.body || typeof error.body !== "object") return null;
  const details = (error.body as { error?: { details?: { local_id?: unknown } } }).error?.details;
  return typeof details?.local_id === "number" ? details.local_id : null;
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return false;
}

/** Status text safe to show in the popup. Never echoes a credential or a raw turn. */
export function publicError(error: unknown): string {
  if (!(error instanceof Error)) return "failed";
  if (error instanceof HttpError) return error.message;
  const allowed = new Set([
    "missing credential",
    "missing-api",
    "missing-thread",
    "invalid-url",
    "raw store URL must not be the ctxlayer server",
    "refusing to send raw text to the ctxlayer server",
    "raw-queue-blocked",
    "no-turns",
    "disabled",
    "site-disabled",
  ]);
  if (allowed.has(error.message)) return error.message;
  if (error.message.startsWith("ctxlayer request failed")) return error.message;
  return "failed";
}

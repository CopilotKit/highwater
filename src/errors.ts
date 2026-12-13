/**
 * An error whose message is safe to log and to post: whoever throws it builds the message from fixed text,
 * ids, statuses and paths only, never from a response body, a header, a URL query or a secret.
 * ApiError, NotionError, SlackPostError and ConnectorError are SafeErrors.
 */
export class SafeError extends Error {}

/** A connector failure with a message the connector wrote itself (e.g. "github: no installation token returned"). */
export class ConnectorError extends SafeError {
  override readonly name = "ConnectorError";
}

/**
 * Error text that is safe to log and to post. The message of a SafeError is safe by construction; any
 * other error gives its class name only, because its message can carry request details.
 */
export function safeError(e: unknown): string {
  if (e instanceof SafeError) return e.message;
  if (e instanceof Error) return e.name;
  return "unknown error";
}

/** The pg or Node error code of an error, or of its cause (undici puts network codes there). */
function errorCode(e: Error): string | undefined {
  const own = "code" in e ? e.code : undefined;
  const c = own ?? (e.cause instanceof Error && "code" in e.cause ? e.cause.code : undefined);
  return typeof c === "string" ? c : undefined;
}

/** safeError plus safe context for the local log only (never Slack): the error class and a pg/Node code. */
export function errorFields(e: unknown): { error: string; name?: string; code?: string } {
  if (!(e instanceof Error)) return { error: safeError(e) };
  const code = errorCode(e);
  return { error: safeError(e), name: e.name, ...(code ? { code } : {}) };
}

/**
 * Extra fields for the local log (never Slack) so a bug can be found: the message, code and stack of an
 * unexpected error. A SafeError already says everything safe in its message, so it adds nothing.
 */
export function errorDetail(e: unknown): { message?: string; code?: string; stack?: string } {
  if (e instanceof SafeError || !(e instanceof Error)) return {};
  const code = errorCode(e);
  return { message: e.message, ...(code ? { code } : {}), stack: e.stack };
}

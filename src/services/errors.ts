import { DrizzleQueryError } from "drizzle-orm";

export class AuthError extends Error {}
export class ForbiddenError extends Error {}
export class NotFoundError extends Error {}
export class StaleVersionError extends Error {
  constructor(public expected: number, public actual: number) {
    super(`stale version: expected ${expected}, actual ${actual}`);
  }
}
export class ConflictError extends Error {}
export class ValidationError extends Error {}
// The embedded database has stopped and could not be opened again: no answer could be trusted, so none is given.
export class DatabaseDownError extends Error {}
// drizzle wraps the error of the driver as `cause`.
export function databaseDown(e: unknown): DatabaseDownError | null {
  const layers = [e, (e as { cause?: unknown } | null)?.cause];
  return (layers.find((l) => l instanceof DatabaseDownError) as DatabaseDownError | undefined) ?? null;
}

// Errors whose message is safe to show a client, with their HTTP status. Client
// input the database rejects (malformed uuid/enum, NUL byte, missing required
// value, unknown referenced id) is a 400 carrying only the driver's message,
// never the query text. null means an internal fault.
export function clientError(err: unknown): { status: 400 | 401 | 403 | 404 | 409; message: string } | null {
  if (err instanceof StaleVersionError || err instanceof ConflictError) return { status: 409, message: err.message };
  if (err instanceof AuthError) return { status: 401, message: err.message };
  if (err instanceof ForbiddenError) return { status: 403, message: err.message };
  if (err instanceof NotFoundError) return { status: 404, message: err.message };
  if (err instanceof ValidationError) return { status: 400, message: err.message };
  const pg = err as { code?: unknown; message?: string; cause?: { code?: unknown; message?: string } };
  const pgCode = String(pg?.code ?? pg?.cause?.code ?? "");
  if (/^22|^2350[23]$/.test(pgCode)) return { status: 400, message: `invalid input: ${pg.cause?.message ?? pg.message}` };
  return null;
}

// A failed query's message carries the SQL text and its parameters; never echo it.
export function publicMessage(e: unknown): string {
  if (!(e instanceof DrizzleQueryError)) return (e as Error).message;
  return clientError(e)?.message ?? "invalid input: rejected by the database";
}

// The database's reason. A failed query's own message is the SQL text and its parameters,
// which for an indexed document are its text and vectors. Cut, as some reasons quote a value.
export function errorReason(e: unknown): string {
  if (!(e instanceof DrizzleQueryError)) return (e as Error).message;
  const cause = e.cause as (Error & { code?: string }) | undefined;
  return (cause?.message || cause?.code || "query failed").slice(0, 300);
}

// The stack starts with the message, which for a failed query holds the parameters.
export function errorStack(err: unknown): string {
  const e = err as Error;
  return String(e?.stack ?? e).replace(e?.message, () => errorReason(e));
}

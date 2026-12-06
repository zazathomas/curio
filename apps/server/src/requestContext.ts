/**
 * Per-request context carried through async work with `AsyncLocalStorage`, so a request id
 * reaches log lines and audit rows without threading it through every service signature.
 *
 * The id is taken from an incoming `X-Request-Id` header when it is well-formed (so a reverse
 * proxy or tracing system can correlate), otherwise generated. It is echoed on every response.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestContext {
  requestId: string;
}

export const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const storage = new AsyncLocalStorage<RequestContext>();

/** Accept a caller-supplied id only when it is short and printable; otherwise mint one. */
export function resolveRequestId(incoming: string | undefined | null): string {
  const trimmed = incoming?.trim() ?? '';
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : randomUUID();
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

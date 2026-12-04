/**
 * Service-level errors mapped to uniform HTTP/MCP responses.
 *
 * Non-enumeration (AC-8): unauthorized artifact access always produces the same
 * `access_denied` payload with no title/existence hints.
 */

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

export function accessDenied(): ServiceError {
  return new ServiceError(403, 'access_denied', 'You do not have access to this artifact.');
}

export function notFound(message = 'Artifact not found.'): ServiceError {
  return new ServiceError(404, 'not_found', message);
}

export function authenticationRequired(message = 'Sign in to continue.'): ServiceError {
  return new ServiceError(401, 'authentication_required', message);
}

export function invalidRequest(message: string, details?: Record<string, unknown>): ServiceError {
  return new ServiceError(400, 'invalid_request', message, details);
}

export function versionConflict(
  currentVersion: number,
  parentVersion: number,
  diff: string,
): ServiceError {
  return new ServiceError(
    409,
    'version_conflict',
    `Version conflict: you based this change on version ${parentVersion}, but the artifact is at version ${currentVersion}. Rebase using the diff below.`,
    { current_version: currentVersion, parent_version: parentVersion, diff },
  );
}

export function payloadTooLarge(message: string, details?: Record<string, unknown>): ServiceError {
  return new ServiceError(413, 'payload_too_large', message, details);
}

export function unprocessable(code: string, message: string, details?: Record<string, unknown>): ServiceError {
  return new ServiceError(422, code, message, details);
}

export function capabilityBlocked(capability: string, reason: string): ServiceError {
  return new ServiceError(
    422,
    'capability_blocked',
    `Capability "${capability}" cannot be enabled: ${reason}`,
    { capability },
  );
}

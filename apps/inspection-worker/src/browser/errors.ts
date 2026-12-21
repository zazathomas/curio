import type {
  InspectErrorCategory,
  InspectErrorCode,
  InspectErrorDetails,
} from '@curio/shared';

/** Typed inspection worker failure. Messages are controlled, content-free wording. */
export class InspectionError extends Error {
  readonly code: InspectErrorCode;
  readonly category: InspectErrorCategory;
  readonly retryable?: boolean;
  readonly details?: InspectErrorDetails;

  constructor(
    code: InspectErrorCode,
    category: InspectErrorCategory,
    message: string,
    options: { retryable?: boolean; details?: InspectErrorDetails } = {},
  ) {
    super(message);
    this.name = 'InspectionError';
    this.code = code;
    this.category = category;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isInspectionError(value: unknown): value is InspectionError {
  return value instanceof InspectionError;
}

export const RENDER_FAILURE_CODES: ReadonlySet<InspectErrorCode> = new Set([
  'render_timeout',
  'renderer_crashed',
  'render_failed',
  'interaction_failed',
  'locator_not_found',
  'locator_ambiguous',
  'comparison_failed',
]);

import { describe, expect, it } from 'vitest';
import { describeBrokenChain } from '../src/pages/AdminPage';
import type { AuditVerifyResponse } from '../src/lib/api';

const HASH_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const HASH_B = '0f9e8d7c6b5a4132f1e0d9c8b7a69485f4e3d2c1b0a9988776655443322110ab';

function broken(overrides: Partial<AuditVerifyResponse> = {}): AuditVerifyResponse {
  return {
    ok: false,
    rows: 7,
    chain_head: HASH_A,
    first_bad_id: 4,
    firstBadId: 4,
    expected_prev_hash: HASH_A,
    actual_prev_hash: HASH_B,
    ...overrides,
  };
}

describe('operator audit chain status copy', () => {
  it('names the exact broken row and the hash mismatch from the snake_case wire fields', () => {
    const status = describeBrokenChain(broken());
    expect(status.headline).toBe('Chain broken at row #4.');
    expect(status.detail).toContain('a1b2c3d4e5f6…');
    expect(status.detail).toContain('0f9e8d7c6b5a…');
    // Only a preview of each hash is shown, never the full 64 hex characters.
    expect(status.detail).not.toContain(HASH_A);
    expect(status.detail).not.toContain(HASH_B);
    expect(status.headline + (status.detail ?? '')).not.toMatch(/unknown/i);
  });

  it('still names the row when only the camelCase alias is present (older server)', () => {
    const status = describeBrokenChain(broken({ first_bad_id: null, firstBadId: 9 }));
    expect(status.headline).toBe('Chain broken at row #9.');
  });

  it('omits the mismatch detail when the server reports no hashes', () => {
    const status = describeBrokenChain(broken({ expected_prev_hash: null, actual_prev_hash: null }));
    expect(status).toEqual({ headline: 'Chain broken at row #4.', detail: null });
  });

  it('falls back to a generic headline only when no row is reported at all', () => {
    const status = describeBrokenChain(broken({ first_bad_id: null, firstBadId: undefined }));
    expect(status).toEqual({ headline: 'Chain broken.', detail: null });
  });
});

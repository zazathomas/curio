/**
 * Phase 3 exit gate — Helm chart validation (PHASE-3-PLAN §4 last row).
 *
 * Runs the same script CI runs (`scripts/helm-verify.sh`): `helm lint`, two `helm template`
 * renders, and structural assertions about hardened security contexts, probes, dual-host
 * ingress paths, and the no-egress export-worker NetworkPolicy. Skips only when the `helm`
 * binary is unavailable, and reports that clearly so a local run is honest.
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function hasHelm(): boolean {
  const result = spawnSync('helm', ['version', '--short'], { encoding: 'utf8' });
  return result.status === 0;
}

describe('Phase 3 Helm chart (CI gate)', () => {
  it('lints and renders with hardened defaults', () => {
    if (!hasHelm()) {
      // CI installs helm, so this gate always runs there; local runs may not have it.
      console.warn('[phase3-exit] helm not installed; skipping the chart gate locally');
      return;
    }
    const result = spawnSync('./scripts/helm-verify.sh', [], { cwd: repoRoot, encoding: 'utf8' });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('[helm-verify] ok');
  });
});

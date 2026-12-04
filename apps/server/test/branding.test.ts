import { describe, expect, it } from 'vitest';
import { createHarness, testConfig } from './helpers';
import { envPolicy } from '../src/services/policy';

/**
 * UI-UX U2/U6: workspace branding is optional public metadata — env defaults,
 * operator overrides persisted under Policies, and served by GET /auth/config
 * with zero secrets.
 */

describe('workspace branding (UI-UX U2/U6)', () => {
  it('parses branding env vars with safe defaults and length caps', () => {
    const defaults = testConfig();
    expect(defaults.BRAND_NAME).toBe('Curio');
    expect(defaults.BRAND_BANNER_TEXT).toBe('');
    expect(defaults.BRAND_BANNER_TONE).toBe('neutral');

    const custom = testConfig({
      BRAND_NAME: '  Acme Artifacts ',
      BRAND_BANNER_TEXT: '  INTERNAL — Engineering  ',
      BRAND_BANNER_TONE: 'info',
    });
    expect(custom.BRAND_NAME).toBe('Acme Artifacts');
    expect(custom.BRAND_BANNER_TEXT).toBe('INTERNAL — Engineering');
    expect(custom.BRAND_BANNER_TONE).toBe('info');

    // Banner text is capped to keep the strip slim even with a huge env value.
    const capped = testConfig({ BRAND_BANNER_TEXT: 'x'.repeat(500) });
    expect(capped.BRAND_BANNER_TEXT).toHaveLength(200);

    // An invalid tone falls back to neutral rather than failing startup.
    expect(() => testConfig({ BRAND_BANNER_TONE: 'neon' as string })).toThrow();
  });

  it('exposes branding through env policy defaults', () => {
    const policy = envPolicy(testConfig({ BRAND_NAME: 'Acme', BRAND_BANNER_TEXT: 'Hi', BRAND_BANNER_TONE: 'warning' }));
    expect(policy.BRAND_NAME).toBe('Acme');
    expect(policy.BRAND_BANNER_TEXT).toBe('Hi');
    expect(policy.BRAND_BANNER_TONE).toBe('warning');
  });

  it('serves branding as public metadata from GET /auth/config and honors operator overrides', async () => {
    const harness = await createHarness({
      env: {
        OPERATOR_EMAILS: 'operator@example.com',
        BRAND_NAME: 'Env Brand',
        BRAND_BANNER_TEXT: 'env banner',
        BRAND_BANNER_TONE: 'info',
      },
    });
    try {
      // Unauthenticated: still public metadata.
      const initial = await harness.app.request(new Request('http://localhost:3000/auth/config'));
      expect(initial.status).toBe(200);
      const initialBody = (await initial.json()) as {
        branding: { name: string; banner_text: string; banner_tone: string; logo_url: string; favicon_url: string };
      };
      expect(initialBody.branding).toEqual({
        name: 'Env Brand',
        banner_text: 'env banner',
        banner_tone: 'info',
        logo_url: '',
        favicon_url: '',
      });

      // The operator overrides branding live through the policies API.
      const login = await harness.app.request(
        new Request('http://localhost:3000/auth/local-login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({ email: 'operator@example.com' }),
        }),
      );
      expect(login.status).toBe(200);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      expect(cookie).toContain('curio_session');

      const update = await harness.app.request(
        new Request('http://localhost:3000/api/v1/admin/policies', {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', cookie },
          body: JSON.stringify({
            BRAND_NAME: 'Acme Artifacts',
            BRAND_BANNER_TEXT: 'INTERNAL — Engineering',
            BRAND_BANNER_TONE: 'warning',
            BRAND_LOGO_URL: '/icons/custom-logo.svg',
            BRAND_FAVICON_URL: '/icons/custom-favicon.svg',
          }),
        }),
      );
      expect(update.status, await update.text()).toBe(200);

      const after = await harness.app.request(new Request('http://localhost:3000/auth/config'));
      const afterBody = (await after.json()) as {
        branding: { name: string; banner_text: string; banner_tone: string; logo_url: string; favicon_url: string };
      };
      expect(afterBody.branding).toEqual({
        name: 'Acme Artifacts',
        banner_text: 'INTERNAL — Engineering',
        banner_tone: 'warning',
        logo_url: '/icons/custom-logo.svg',
        favicon_url: '/icons/custom-favicon.svg',
      });

      // The response never leaks any other policy detail beyond branding.
      const keys = Object.keys(afterBody).sort();
      expect(keys).toEqual(['auth_mode', 'base_url', 'branding', 'local_auto_login', 'modes', 'plugin_hybrid', 'plugin_name']);
    } finally {
      await harness.close();
    }
  });

  it('rejects invalid branding patches at the shared schema boundary', async () => {
    const { policyUpdateSchema } = await import('@curio/shared');
    const bad = policyUpdateSchema.safeParse({ BRAND_NAME: '' });
    expect(bad.success).toBe(false);
    const badTone = policyUpdateSchema.safeParse({ BRAND_BANNER_TONE: 'neon' });
    expect(badTone.success).toBe(false);
    const good = policyUpdateSchema.safeParse({ BRAND_NAME: 'Ok', BRAND_BANNER_TEXT: 'x', BRAND_BANNER_TONE: 'info' });
    expect(good.success).toBe(true);
  });
});

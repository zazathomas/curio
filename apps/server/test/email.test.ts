import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EmailService } from '../src/services/email.js';
import { createLogger, type Logger } from '../src/logger.js';
import { createHarness, jsonRequest, testConfig, type Harness } from './helpers.js';

const email = new EmailService(testConfig(), createLogger('silent'));

const smtp = vi.hoisted(() => ({ sendMail: vi.fn<(options: Record<string, unknown>) => Promise<{ response: string }>>() }));
// The SMTP path is exercised without a network: nodemailer's transport is a recording stub.
vi.mock('nodemailer', () => ({ createTransport: () => ({ sendMail: smtp.sendMail }) }));

let harness: Harness | undefined;
let sinkDir: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
  if (harness) await harness.close();
  harness = undefined;
  if (sinkDir) await rm(sinkDir, { recursive: true, force: true });
  sinkDir = undefined;
});

describe('email templates (EM-2, EM-3)', () => {
  it('never embeds artifact content, raw tokens, or tracking pixels', () => {
    const invitation = email.invitation({
      to: 'invitee@example.com',
      inviterEmail: 'owner@example.com',
      title: 'Deploy review',
      type: 'text/markdown',
      role: 'viewer',
      expiresAt: Date.now() + 86_400_000,
      artifactUrl: 'http://localhost:3000/auth/verify?token=abc',
      reportUrl: 'http://localhost:3000/.well-known/security.txt',
    });
    expect(invitation.kind).toBe('invitation');
    expect(invitation.text).toContain('Deploy review');
    expect(invitation.text).toContain('owner@example.com');
    expect(invitation.text).not.toContain('<script');
    // No remote images / tracking pixels in HTML.
    expect(invitation.html).not.toMatch(/<img/i);
    expect(invitation.html).not.toMatch(/https?:\/\/(?!localhost)[^"']*\.(png|gif|jpg)/i);
    expect(invitation.html).not.toContain('<iframe');

    const tokenCreated = email.tokenCreated({
      to: 'owner@example.com',
      tokenName: 'claude-code',
      scopes: ['curio:read', 'curio:write'],
      expiresAt: null,
    });
    expect(tokenCreated.text).toContain('claude-code');
    // Token receipt emails never include the secret value.
    expect(tokenCreated.text).not.toMatch(/curio_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{10,}/);

    const magic = email.magicLink({
      to: 'someone@example.com',
      link: 'http://localhost:3000/auth/verify?token=single-use',
      ttlMinutes: 15,
      purpose: 'signin',
    });
    expect(magic.text).toContain('http://localhost:3000/auth/verify');
    expect(magic.text).toContain('expires in 15 minutes');
    expect(magic.html).not.toMatch(/<img/i);

    const confirmation = email.pendingConfirmation({
      to: 'owner@example.com',
      confirmationUrl: 'http://localhost:3000/confirm/abc',
      code: 'ABC-123',
      summary: 'Share "Deploy review" with teammate@example.com as viewer',
      expiresAt: Date.now() + 3600_000,
    });
    expect(confirmation.text).toContain('ABC-123');
    expect(confirmation.text).toContain('http://localhost:3000/confirm/abc');
    expect(confirmation.html).not.toMatch(/<img/i);
  });

  it('escapes user-controlled metadata in HTML', () => {
    const message = email.invitation({
      to: 'invitee@example.com',
      inviterEmail: 'owner@example.com',
      title: '<img src=x onerror=alert(1)>',
      type: 'text/html',
      role: 'viewer',
      expiresAt: Date.now(),
      artifactUrl: 'http://localhost:3000/a/x',
      reportUrl: 'http://localhost:3000/.well-known/security.txt',
    });
    // The dangerous markup is escaped: no live <img> tag is emitted.
    expect(message.html).not.toContain('<img');
    expect(message.html).not.toContain('onerror=alert(1)>');
    expect(message.html).toContain('&lt;img');
  });
});

describe('local mail sink (AGENTS.md §2.8 zero leakage)', () => {
  function capturingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const make = (): Logger => ({
      debug: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
      info: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
      warn: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
      error: (message, fields) => lines.push(`${message} ${JSON.stringify(fields ?? {})}`),
      child: () => make(),
    });
    return { logger: make(), lines };
  }

  /** Everything the process writes to stdout while `run` executes: console.* and direct writes. */
  async function captureStdout<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
    const chunks: string[] = [];
    const push = (...args: unknown[]) => {
      chunks.push(args.map((part) => (typeof part === 'string' ? part : String(part))).join(' '));
    };
    const mocks = [
      ...(['log', 'info', 'warn', 'error'] as const).map((sink) => vi.spyOn(console, sink).mockImplementation(push)),
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        push(chunk);
        return true;
      }) as typeof process.stdout.write),
    ];
    try {
      const result = await run();
      return { result, output: chunks.join('\n') };
    } finally {
      for (const mock of mocks) mock.mockRestore();
    }
  }

  /** Logger envelope fields; everything else on an `email_*` entry is delivery metadata. */
  const LOG_ENVELOPE = ['ts', 'level', 'msg', 'request_id'];

  it('spools messages as owner-only JSON files when SMTP is not configured', async () => {
    sinkDir = await mkdtemp(path.join(tmpdir(), 'curio-mail-sink-'));
    const dir = path.join(sinkDir, 'nested', 'mail'); // created on first use
    const { logger, lines } = capturingLogger();
    const service = new EmailService(testConfig({ EMAIL_SINK_DIR: dir }), logger);
    expect(service.enabled).toBe(false);
    expect(service.sinkDir).toBe(dir);
    expect(await service.listLocalMessages()).toEqual([]);

    const first = await service.send(service.tokenRevoked({ to: 'owner@example.com', tokenName: 'old token' }));
    const second = await service.send(
      service.tokenCreated({ to: 'owner@example.com', tokenName: 'claude-code', scopes: ['curio:read'], expiresAt: null }),
    );
    expect(first).toEqual({ delivered: false, transport: 'local_sink', deliveryId: expect.any(String) });
    expect(second.deliveryId).not.toBe(first.deliveryId);

    // The file holds the whole message, for the developer who reads the sink.
    const stored = JSON.parse(await readFile(path.join(dir, `${first.deliveryId}.json`), 'utf8')) as Record<string, unknown>;
    expect(stored).toEqual({
      delivery_id: first.deliveryId,
      created_at: expect.any(Number),
      kind: 'token_revoked',
      to: 'owner@example.com',
      subject: 'Curio API token "old token" was revoked',
      text: 'The API token "old token" was revoked and can no longer be used.',
      html: expect.stringContaining('revoked'),
    });

    // Only the sink's own files count, in send order.
    await writeFile(path.join(dir, 'stray.json'), '{"not":"a message"}');
    await writeFile(path.join(dir, 'notes.txt'), 'ignored');
    const listed = await service.listLocalMessages();
    expect(listed.map((message) => message.delivery_id)).toEqual([first.deliveryId, second.deliveryId]);
    expect(listed[1]).toMatchObject({ kind: 'token_created', to: 'owner@example.com' });

    // The log carries delivery metadata only: no recipient, subject or body.
    expect(lines).toEqual([
      `email_local_sink {"delivery_id":"${first.deliveryId}","kind":"token_revoked","status":"spooled"}`,
      `email_local_sink {"delivery_id":"${second.deliveryId}","kind":"token_created","status":"spooled"}`,
    ]);

    if (process.platform !== 'win32') {
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(dir, `${first.deliveryId}.json`))).mode & 0o777).toBe(0o600);
    }
  });

  it('expires only matching local deliveries, leaving fresh, partial and unrelated files alone', async () => {
    sinkDir = await mkdtemp(path.join(tmpdir(), 'curio-mail-sink-'));
    const config = testConfig({ EMAIL_SINK_DIR: sinkDir, EMAIL_SINK_RETENTION_HOURS: '2' });
    const service = new EmailService(config, createLogger('silent'));
    const message = service.tokenRevoked({ to: 'owner@example.com', tokenName: 'obsolete' });
    const old = await service.send(message);
    const fresh = await service.send(message);
    const [first] = await service.listLocalMessages();
    const unrelated = crypto.randomUUID() + '.json';
    const partial = old.deliveryId + '.json.partial';
    await writeFile(path.join(sinkDir, unrelated), JSON.stringify(first));
    await writeFile(path.join(sinkDir, partial), 'unfinished');
    const expiry = first!.created_at + 2 * 3_600_000;
    await service.pruneLocalMessages(expiry - 1);
    expect(await service.listLocalMessages()).toHaveLength(2);
    await Promise.all([service.pruneLocalMessages(expiry), service.pruneLocalMessages(expiry)]);
    expect((await readdir(sinkDir)).sort()).toEqual([fresh.deliveryId + '.json', unrelated, partial].sort());
    expect((await service.listLocalMessages()).map((item) => item.delivery_id)).toEqual([fresh.deliveryId]);
  });

  it('tightens an existing sink directory to owner-only', async () => {
    sinkDir = await mkdtemp(path.join(tmpdir(), 'curio-mail-sink-'));
    if (process.platform !== 'win32') await chmod(sinkDir, 0o755);
    const service = new EmailService(testConfig({ EMAIL_SINK_DIR: sinkDir }), createLogger('silent'));

    await service.send(service.newSession({ to: 'owner@example.com', userAgent: null, ip: null, at: Date.now() }));

    expect((await readdir(sinkDir)).filter((name) => name.endsWith('.json'))).toHaveLength(1);
    if (process.platform !== 'win32') expect((await stat(sinkDir)).mode & 0o777).toBe(0o700);
  });

  it('reports a spool failure by delivery id without the message and rethrows', async () => {
    // A regular file cannot serve as the sink directory: `mkdir` fails with ENOTDIR.
    sinkDir = await mkdtemp(path.join(tmpdir(), 'curio-mail-sink-'));
    const blocking = path.join(sinkDir, 'blocking');
    await writeFile(blocking, '');
    const { logger, lines } = capturingLogger();
    const service = new EmailService(testConfig({ EMAIL_SINK_DIR: path.join(blocking, 'mail') }), logger);

    const message = service.magicLink({
      to: 'dev@example.com',
      link: 'http://localhost:3000/auth/verify?token=unspoolable-secret',
      ttlMinutes: 15,
      purpose: 'signin',
    });
    await expect(service.send(message)).rejects.toThrow();

    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatch(/^email_local_sink \{"delivery_id":"[^"]+","kind":"magic_link","status":"failed"\}$/);
    expect(line).not.toContain('unspoolable-secret');
    expect(line).not.toContain('dev@example.com');
  });

  it('delivers over SMTP with a delivery id header and logs delivery metadata only', async () => {
    smtp.sendMail.mockResolvedValue({ response: '250 OK' });
    const { logger, lines } = capturingLogger();
    const service = new EmailService(
      testConfig({ SMTP_HOST: 'smtp.test', SMTP_FROM: 'curio@example.com' }),
      logger,
    );
    expect(service.enabled).toBe(true);

    const result = await service.send(
      service.magicLink({
        to: 'signin@example.com',
        link: 'http://localhost:3000/auth/verify?token=smtp-secret',
        ttlMinutes: 15,
        purpose: 'signin',
      }),
    );
    expect(result).toEqual({ delivered: true, transport: 'smtp', deliveryId: expect.any(String) });

    expect(smtp.sendMail).toHaveBeenCalledTimes(1);
    const mail = smtp.sendMail.mock.calls[0]![0];
    expect(mail).toMatchObject({
      from: 'Curio <curio@example.com>',
      to: 'signin@example.com',
      subject: 'Your Curio sign-in link',
      text: expect.stringContaining('token=smtp-secret'),
    });
    expect(mail.headers).toEqual({ 'X-Curio-Kind': 'magic_link', 'X-Curio-Delivery-Id': result.deliveryId });

    // Nothing is spooled while SMTP is configured, and the log stays metadata-only.
    expect(await service.listLocalMessages()).toEqual([]);
    expect(lines).toEqual([
      `email_sent {"delivery_id":"${result.deliveryId}","kind":"magic_link","status":"sent"}`,
    ]);
  });

  it('never writes a sign-in URL, confirmation code, recipient or message body to stdout or the structured log', async () => {
    const recipient = 'sink-dev@example.com';
    const confirmationUrl = 'http://localhost:3000/confirm/sink-confirm-77';
    const confirmationCode = 'SINK-42-CODE';
    // Verbose logging is switched on, so anything the app prints reaches console and stdout.
    const { result: app, output } = await captureStdout(async () => {
      const h = await createHarness({ logger: createLogger('debug'), env: { LOG_LEVEL: 'debug' } });
      const requested = await jsonRequest(h.app, '/auth/magic-link', {
        method: 'POST',
        body: JSON.stringify({ email: recipient }),
      });
      expect(requested.status, JSON.stringify(requested.body)).toBe(200);
      // A confirmation code and two more message kinds go through the same transport.
      await h.curio.deps.email.send(
        h.curio.deps.email.pendingConfirmation({
          to: recipient,
          confirmationUrl,
          code: confirmationCode,
          summary: 'Share "Private draft" with teammate@example.com as viewer',
          expiresAt: Date.now() + 3600_000,
        }),
      );
      await h.curio.deps.email.send(
        h.curio.deps.email.commentNotification({
          to: recipient,
          title: 'Private draft',
          slug: 'private-draft',
          authorEmail: 'teammate@example.com',
          version: 3,
          reply: false,
          anchorKind: null,
          artifactUrl: 'http://localhost:3000/a/private-draft',
        }),
      );
      return h;
    });
    harness = app;

    // The messages are intact in the sink, which is the only place they exist.
    const spooled = await harness.curio.deps.email.listLocalMessages();
    expect(spooled.map((message) => message.kind)).toEqual([
      'magic_link',
      'pending_confirmation',
      'comment_notification',
    ]);
    const magic = spooled[0]!;
    expect(magic.to).toBe(recipient);
    const link = magic.text.match(/https?:\/\/\S+/)?.[0];
    const token = link ? new URL(link).searchParams.get('token') : null;
    expect(token).toBeTruthy();
    expect(
      await readdir(harness.config.emailSinkDir),
    ).toEqual(expect.arrayContaining(spooled.map((message) => `${message.delivery_id}.json`)));

    // Nothing private reached stdout, console or the structured log.
    for (const secret of [
      link,
      token,
      recipient,
      magic.subject,
      'Use the link below to continue to Curio',
      confirmationUrl,
      confirmationCode,
      'Share "Private draft"',
      'left a comment in "Private draft"',
    ]) {
      expect(output, String(secret)).not.toContain(String(secret));
    }
    expect(output).not.toContain('/auth/verify?token=');
    expect(output).not.toContain('[curio:email');

    // The structured log names each delivery by id, kind and status, and by nothing else.
    const entries = output
      .split('\n')
      .filter((line) => line.includes('"msg":"email_local_sink"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(3);
    for (const entry of entries) {
      expect(Object.keys(entry).filter((key) => !LOG_ENVELOPE.includes(key)).sort(), JSON.stringify(entry)).toEqual([
        'delivery_id',
        'kind',
        'status',
      ]);
      expect(entry.status).toBe('spooled');
    }
    expect(entries.map((entry) => entry.delivery_id).sort()).toEqual(
      spooled.map((message) => message.delivery_id).sort(),
    );
  });

  it('lets a local developer sign in with the magic link spooled in the sink', async () => {
    harness = await createHarness();
    const requested = await jsonRequest(harness.app, '/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email: 'local-dev@example.com' }),
    });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);

    // What a developer does by hand: open the spooled file and copy the link out of it.
    const sinkDir = harness.config.emailSinkDir;
    const [file] = (await readdir(sinkDir)).filter((name) => name.endsWith('.json'));
    expect(file).toBeTruthy();
    const message = JSON.parse(await readFile(path.join(sinkDir, file!), 'utf8')) as {
      kind: string;
      to: string;
      text: string;
    };
    expect(message).toMatchObject({ kind: 'magic_link', to: 'local-dev@example.com' });
    const token = new URL(message.text.match(/https?:\/\/\S+/)![0]).searchParams.get('token');
    expect(token).toBeTruthy();

    const verified = await jsonRequest(harness.app, '/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    const cookie = (verified.headers.get('set-cookie') ?? '').match(/curio_session=([^;]+)/)?.[1];
    expect(cookie).toBeTruthy();
    const me = await jsonRequest(harness.app, '/api/v1/me', {
      headers: { cookie: `curio_session=${cookie}` },
    });
    expect(me.body).toMatchObject({ authenticated: true });

    // The spooled link does not outlive the harness.
    await harness.close();
    harness = undefined;
    await expect(stat(sinkDir)).rejects.toThrow();
  });
});

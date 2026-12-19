/**
 * Transactional email (EM-1..EM-3).
 *
 * Templates accept metadata only — never artifact content, raw API tokens, or tracking
 * pixels. Without SMTP configured (local mode) messages are spooled to a restricted local
 * mail sink (a 0700 directory holding 0600 JSON files) instead of being printed, so magic
 * links still work in a zero-config setup without ever reaching stdout or the structured log
 * (AGENTS.md §2.8).
 */

import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { artifactKindLabel } from '@curio/shared';

export const EMAIL_KINDS = [
  'magic_link',
  'invitation',
  'invitation_sso',
  'sharing_changed',
  'token_created',
  'token_revoked',
  'pending_confirmation',
  'new_session',
  'retention_notice',
  'policy_change',
  'comment_notification',
  'mention_notification',
] as const;

export type EmailKind = (typeof EMAIL_KINDS)[number];

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  kind: EmailKind;
}

export interface SendResult {
  delivered: boolean;
  transport: 'smtp' | 'local_sink';
  /** Correlates the send with its log entry and, on the local sink, its `<delivery_id>.json` file. */
  deliveryId: string;
}

/** One message as spooled in the local sink. Holds sign-in links: never log or serve it. */
export const spooledEmailSchema = z.object({
  delivery_id: z.string().min(1),
  created_at: z.number().int(),
  kind: z.enum(EMAIL_KINDS),
  to: z.string(),
  subject: z.string(),
  text: z.string(),
  html: z.string(),
});
export type SpooledEmail = z.infer<typeof spooledEmailSchema>;

const SINK_DIR_MODE = 0o700;
const SINK_FILE_MODE = 0o600;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(heading: string, bodyHtml: string, footer: string): string {
  return [
    '<!doctype html><html><body style="margin:0;padding:24px;background:#f6f6f7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#16181d">',
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">',
    `<tr><td style="padding:24px 24px 8px"><h1 style="margin:0;font-size:18px;line-height:1.4">${escapeHtml(heading)}</h1></td></tr>`,
    `<tr><td style="padding:8px 24px 24px;font-size:14px;line-height:1.6">${bodyHtml}</td></tr>`,
    `<tr><td style="padding:16px 24px 24px;border-top:1px solid #eef0f3;font-size:12px;color:#6b7280">${escapeHtml(footer)}</td></tr>`,
    '</table></body></html>',
  ].join('');
}

function button(href: string, label: string): string {
  return `<p style="margin:16px 0"><a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 16px;background:#16181d;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(label)}</a></p>`;
}

export class EmailService {
  private transport: import('nodemailer').Transporter | null = null;
  /** Stamp of the last spooled message; bumped past the wall clock so sends keep their order. */
  private lastStamp = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  get enabled(): boolean {
    return typeof this.config.SMTP_HOST === 'string' && this.config.SMTP_HOST.length > 0;
  }

  /** Directory that receives messages while SMTP is unconfigured (`EMAIL_SINK_DIR`). */
  get sinkDir(): string {
    return this.config.emailSinkDir;
  }

  private async getTransport(): Promise<import('nodemailer').Transporter | null> {
    if (!this.enabled) return null;
    if (this.transport) return this.transport;
    const nodemailer = await import('nodemailer');
    this.transport = nodemailer.createTransport({
      host: this.config.SMTP_HOST,
      port: this.config.SMTP_PORT,
      secure: this.config.SMTP_PORT === 465,
      requireTLS: this.config.SMTP_TLS,
      ...(this.config.SMTP_USER
        ? { auth: { user: this.config.SMTP_USER, pass: this.config.SMTP_PASSWORD ?? '' } }
        : {}),
    });
    return this.transport;
  }

  /** Create the sink as an owner-only directory; an existing directory is tightened too. */
  private async ensureSinkDir(): Promise<string> {
    await mkdir(this.sinkDir, { recursive: true, mode: SINK_DIR_MODE });
    // `mkdir` applies the mode under the process umask and never to a directory that already exists.
    if (process.platform !== 'win32') await chmod(this.sinkDir, SINK_DIR_MODE);
    return this.sinkDir;
  }

  /**
   * Spool one message as an owner-only JSON file. The file is written under a temporary name
   * and renamed into place, so a reader never observes a half-written message.
   */
  private async spool(message: EmailMessage, deliveryId: string): Promise<void> {
    const dir = await this.ensureSinkDir();
    // A strictly increasing stamp keeps two sends in the same millisecond in order.
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    const record: SpooledEmail = {
      delivery_id: deliveryId,
      created_at: this.lastStamp,
      kind: message.kind,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    };
    const partial = path.join(dir, `${deliveryId}.json.partial`);
    await writeFile(partial, `${JSON.stringify(record, null, 2)}\n`, { mode: SINK_FILE_MODE, flag: 'wx' });
    await rename(partial, path.join(dir, `${deliveryId}.json`));
  }

  /** Only consider this sink's own records. Never follow links or remove unrelated JSON files. */
  private async *localMessages(): AsyncGenerator<SpooledEmail> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.sinkDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(entry.name)) continue;
      const message = await this.readSpooled(path.join(this.sinkDir, entry.name));
      if (message && entry.name === message.delivery_id + '.json') yield message;
    }
  }

  /** Development tooling only: these records contain sign-in links. Never log or serve them. */
  async listLocalMessages(): Promise<SpooledEmail[]> {
    const messages: SpooledEmail[] = [];
    for await (const message of this.localMessages()) messages.push(message);
    return messages.sort((a, b) => a.created_at - b.created_at);
  }

  async pruneLocalMessages(now = Date.now()): Promise<void> {
    if (this.enabled) return;
    const cutoff = now - this.config.EMAIL_SINK_RETENTION_HOURS * 3_600_000;
    for await (const message of this.localMessages()) {
      if (message.created_at > cutoff) continue;
      try {
        await unlink(path.join(this.sinkDir, message.delivery_id + '.json'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** The spooled message in `file`, or undefined when the file is not one (any more). */
  private async readSpooled(file: string): Promise<SpooledEmail | undefined> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      // Removed since the listing, or not JSON at all: not a spooled message.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
      throw error;
    }
    const parsed = spooledEmailSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }

  async send(message: EmailMessage): Promise<SendResult> {
    const deliveryId = randomUUID();
    const transport = await this.getTransport();
    if (!transport) {
      try {
        await this.spool(message, deliveryId);
      } catch (error) {
        this.logger.warn('email_local_sink', { delivery_id: deliveryId, kind: message.kind, status: 'failed' });
        throw error;
      }
      // Delivery metadata only: never the recipient, subject, body or a link (AGENTS.md §2.8).
      this.logger.info('email_local_sink', { delivery_id: deliveryId, kind: message.kind, status: 'spooled' });
      return { delivered: false, transport: 'local_sink', deliveryId };
    }
    const from = this.config.SMTP_FROM ?? `no-reply@${new URL(this.config.baseUrl).hostname}`;
    const fromName = this.config.SMTP_FROM_NAME ?? 'Curio';
    await transport.sendMail({
      from: `${fromName} <${from}>`,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      // No tracking pixels, no remote images (EM-3).
      headers: { 'X-Curio-Kind': message.kind, 'X-Curio-Delivery-Id': deliveryId },
    });
    // Delivery metadata only, as on the local sink.
    this.logger.info('email_sent', { delivery_id: deliveryId, kind: message.kind, status: 'sent' });
    return { delivered: true, transport: 'smtp', deliveryId };
  }

  magicLink(input: { to: string; link: string; ttlMinutes: number; purpose: 'signin' | 'invite' | 'alias' }): EmailMessage {
    const subject =
      input.purpose === 'invite'
        ? 'You have been invited to a Curio artifact'
        : input.purpose === 'alias'
          ? 'Verify your email alias for Curio'
          : 'Your Curio sign-in link';
    const text = [
      'Use the link below to continue to Curio:',
      '',
      input.link,
      '',
      `This link expires in ${input.ttlMinutes} minutes and can be used once.`,
      'If you did not request it, you can ignore this email.',
    ].join('\n');
    const html = layout(
      subject,
      `${button(input.link, 'Continue to Curio')}<p style="margin:16px 0 0;color:#6b7280">This link expires in ${input.ttlMinutes} minutes and can be used once.</p><p style="margin:8px 0 0;color:#6b7280">If you did not request it, you can ignore this email.</p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'magic_link' };
  }

  invitation(input: {
    to: string;
    inviterEmail: string;
    title: string;
    type: string;
    role: string;
    expiresAt: number | null;
    artifactUrl: string;
    reportUrl: string;
  }): EmailMessage {
    const subject = `${input.inviterEmail} shared "${input.title}" with you on Curio`;
    const expiry = input.expiresAt === null ? 'Never' : new Date(input.expiresAt).toISOString().slice(0, 10);
    const text = [
      `${input.inviterEmail} invited you to collaborate on a Curio artifact.`,
      '',
      `Title: ${input.title}`,
      `Type: ${artifactKindLabel(input.type)}`,
      `Role: ${input.role}`,
      `Invitation expires: ${expiry}`,
      '',
      `Open it: ${input.artifactUrl}`,
      '',
      `Report abuse: ${input.reportUrl}`,
    ].join('\n');
    const html = layout(
      `You have been invited to "${input.title}"`,
      `<p style="margin:0 0 8px">${escapeHtml(input.inviterEmail)} invited you to collaborate on a Curio artifact.</p><ul style="margin:8px 0 16px;padding-left:20px"><li>Title: ${escapeHtml(input.title)}</li><li>Type: ${escapeHtml(artifactKindLabel(input.type))}</li><li>Role: ${escapeHtml(input.role)}</li><li>Expires: ${escapeHtml(expiry)}</li></ul>${button(input.artifactUrl, 'Open artifact')}<p style="margin:8px 0 0;color:#6b7280">Report abuse: <a href="${escapeHtml(input.reportUrl)}">${escapeHtml(input.reportUrl)}</a></p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'invitation' };
  }

  /**
   * AUTH-7 link-less invite for SSO-only recipients: the artifact URL only, never a
   * sign-in token. The recipient signs in through OIDC or the identity plugin.
   */
  invitationSso(input: {
    to: string;
    inviterEmail: string;
    title: string;
    type: string;
    role: string;
    expiresAt: number | null;
    artifactUrl: string;
    reportUrl: string;
  }): EmailMessage {
    const subject = `${input.inviterEmail} shared "${input.title}" with you on Curio`;
    const expiry = input.expiresAt === null ? 'Never' : new Date(input.expiresAt).toISOString().slice(0, 10);
    const text = [
      `${input.inviterEmail} invited you to collaborate on a Curio artifact.`,
      '',
      `Title: ${input.title}`,
      `Type: ${artifactKindLabel(input.type)}`,
      `Role: ${input.role}`,
      `Invitation expires: ${expiry}`,
      '',
      `Open it with your organization sign-in: ${input.artifactUrl}`,
      '',
      `Report abuse: ${input.reportUrl}`,
    ].join('\n');
    const html = layout(
      `You have been invited to "${input.title}"`,
      `<p style="margin:0 0 8px">${escapeHtml(input.inviterEmail)} invited you to collaborate on a Curio artifact.</p><ul style="margin:8px 0 16px;padding-left:20px"><li>Title: ${escapeHtml(input.title)}</li><li>Type: ${escapeHtml(artifactKindLabel(input.type))}</li><li>Role: ${escapeHtml(input.role)}</li><li>Expires: ${escapeHtml(expiry)}</li></ul>${button(input.artifactUrl, 'Open artifact')}<p style="margin:8px 0 0;color:#6b7280">Sign in with your organization account when prompted.</p><p style="margin:8px 0 0;color:#6b7280">Report abuse: <a href="${escapeHtml(input.reportUrl)}">${escapeHtml(input.reportUrl)}</a></p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'invitation_sso' };
  }

  sharingChanged(input: {
    to: string;
    actorEmail: string;
    title: string;
    changes: string[];
    artifactUrl: string;
  }): EmailMessage {
    const subject = `Sharing changed on "${input.title}"`;
    const text = [
      `${input.actorEmail} changed sharing on "${input.title}".`,
      '',
      ...input.changes.map((change) => `- ${change}`),
      '',
      `Review: ${input.artifactUrl}`,
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">${escapeHtml(input.actorEmail)} changed sharing on "${escapeHtml(input.title)}".</p><ul style="margin:8px 0 16px;padding-left:20px">${input.changes.map((change) => `<li>${escapeHtml(change)}</li>`).join('')}</ul>${button(input.artifactUrl, 'Review sharing')}`,
      'You are receiving this because you own this artifact.',
    );
    return { to: input.to, subject, text, html, kind: 'sharing_changed' };
  }

  tokenCreated(input: { to: string; tokenName: string; scopes: string[]; expiresAt: number | null }): EmailMessage {
    const subject = `A new Curio API token "${input.tokenName}" was created`;
    const expiry = input.expiresAt ? new Date(input.expiresAt).toISOString() : 'never';
    const text = [
      `A new API token was created for your account.`,
      '',
      `Label: ${input.tokenName}`,
      `Scopes: ${input.scopes.join(', ')}`,
      `Expires: ${expiry}`,
      '',
      'The token value is shown once in the Curio UI and is never included in email.',
      'If this was not you, revoke it in Settings immediately.',
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">A new API token was created for your account.</p><ul style="margin:8px 0 16px;padding-left:20px"><li>Label: ${escapeHtml(input.tokenName)}</li><li>Scopes: ${escapeHtml(input.scopes.join(', '))}</li><li>Expires: ${escapeHtml(expiry)}</li></ul><p style="margin:0;color:#6b7280">The token value is shown once in the Curio UI and is never included in email.</p>`,
      'If this was not you, revoke the token in Settings immediately.',
    );
    return { to: input.to, subject, text, html, kind: 'token_created' };
  }

  tokenRevoked(input: { to: string; tokenName: string }): EmailMessage {
    const subject = `Curio API token "${input.tokenName}" was revoked`;
    const text = `The API token "${input.tokenName}" was revoked and can no longer be used.`;
    return {
      to: input.to,
      subject,
      text,
      html: layout(subject, `<p style="margin:0">${escapeHtml(text)}</p>`, 'Curio — agent artifacts platform'),
      kind: 'token_revoked',
    };
  }

  /** CM-8: retention notices state what happened and when — never artifact content. */  retentionNotice(input: {
    to: string;
    title: string;
    slug: string;
    action: 'soft_deleted' | 'purged';
    purgeAfter?: number;
    artifactUrl: string;
  }): EmailMessage {
    const subject =
      input.action === 'soft_deleted'
        ? `Curio will purge "${input.title}"`
        : `Curio purged "${input.title}"`;
    const when = input.purgeAfter ? new Date(input.purgeAfter).toISOString() : null;
    const text =
      input.action === 'soft_deleted'
        ? [
            `The retention policy (RETENTION_DAYS) soft-deleted "${input.title}".`,
            when ? `It will be permanently deleted after ${when}.` : '',
            `Restore it or place a legal hold: ${input.artifactUrl}`,
          ]
            .filter(Boolean)
            .join('\n')
        : [
            `The retention policy permanently deleted "${input.title}" (${input.slug}) after its purge grace period.`,
            'This action cannot be undone.',
          ].join('\n');
    const html = layout(
      subject,
      input.action === 'soft_deleted'
        ? `<p style="margin:0 0 8px">The retention policy soft-deleted <strong>${escapeHtml(input.title)}</strong>.</p>${when ? `<p style="margin:0 0 8px">It will be permanently deleted after ${escapeHtml(when)}.</p>` : ''}${button(input.artifactUrl, 'Open in Curio')}`
        : `<p style="margin:0 0 8px">The retention policy permanently deleted <strong>${escapeHtml(input.title)}</strong> (<code>${escapeHtml(input.slug)}</code>).</p><p style="margin:0;color:#6b7280">This action cannot be undone.</p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'retention_notice' };
  }

  pendingConfirmation(input: {
    to: string;
    confirmationUrl: string;
    code: string;
    summary: string;
    expiresAt: number;
  }): EmailMessage {
    const subject = 'Confirm a Curio agent action';
    const expires = new Date(input.expiresAt).toISOString();
    const text = [
      'An agent requested an action that needs your confirmation:',
      '',
      input.summary,
      '',
      `Confirmation code: ${input.code}`,
      `Confirm or deny: ${input.confirmationUrl}`,
      '',
      `This request expires at ${expires}. If you ignore it, nothing happens.`,
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">An agent requested an action that needs your confirmation:</p><p style="margin:0 0 16px;font-weight:600">${escapeHtml(input.summary)}</p><p style="margin:0 0 8px">Confirmation code: <code>${escapeHtml(input.code)}</code></p>${button(input.confirmationUrl, 'Review and confirm')}<p style="margin:8px 0 0;color:#6b7280">This request expires at ${escapeHtml(expires)}. If you ignore it, nothing happens.</p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'pending_confirmation' };
  }

  /** AD-2: a policy tightening changed access to the owner's artifact. Metadata only. */
  policyNotice(input: {
    to: string;
    title: string;
    slug: string;
    changes: string[];
    artifactUrl: string;
  }): EmailMessage {
    const subject = `Curio policy changed access to "${input.title}"`;
    const text = [
      'An operator tightened a Curio policy and it changed access to one of your artifacts.',
      '',
      `Artifact: ${input.title} (${input.slug})`,
      '',
      ...input.changes.map((change) => `- ${change}`),
      '',
      `Review it: ${input.artifactUrl}`,
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">An operator tightened a Curio policy and it changed access to one of your artifacts.</p><p style="margin:0 0 8px"><strong>${escapeHtml(input.title)}</strong> (<code>${escapeHtml(input.slug)}</code>)</p><ul style="margin:8px 0 16px;padding-left:20px">${input.changes
        .map((change) => `<li>${escapeHtml(change)}</li>`)
        .join('')}</ul>${button(input.artifactUrl, 'Review artifact')}`,
      'You are receiving this because you own this artifact.',
    );
    return { to: input.to, subject, text, html, kind: 'policy_change' };
  }

  /**
   * EM-2 opt-in comment notification: metadata only. The comment body and artifact content
   * stay in Curio (EM-3).
   */
  commentNotification(input: {
    to: string;
    title: string;
    slug: string;
    authorEmail: string;
    version: number;
    reply: boolean;
    anchorKind: string | null;
    artifactUrl: string;
  }): EmailMessage {
    const what = input.reply ? 'replied to a comment thread' : 'left a comment';
    const where = input.anchorKind ? ` on a ${input.anchorKind.replace(/_/g, ' ')}` : '';
    const subject = `New comment on "${input.title}"`;
    const text = [
      `${input.authorEmail} ${what}${where} in "${input.title}" (v${input.version}).`,
      '',
      'The comment text is not included in email. Open Curio to read and reply:',
      input.artifactUrl,
      '',
      'You receive these because comment notifications are enabled in Settings.',
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">${escapeHtml(input.authorEmail)} ${escapeHtml(what)}${escapeHtml(where)} in <strong>${escapeHtml(input.title)}</strong> (v${input.version}).</p><p style="margin:0 0 8px;color:#6b7280">The comment text is not included in email.</p>${button(input.artifactUrl, 'Open the thread')}`,
      'You receive these because comment notifications are enabled in Settings.',
    );
    return { to: input.to, subject, text, html, kind: 'comment_notification' };
  }

  /**
   * M25: an `@mention` notice. Metadata only — mentioner, artifact, role, canonical link.
   * The comment body never leaves Curio (EM-3).
   */
  mentionNotification(input: {
    to: string;
    title: string;
    slug: string;
    mentionerEmail: string;
    role: string | null;
    artifactUrl: string;
  }): EmailMessage {
    const subject = `${input.mentionerEmail} mentioned you in "${input.title}"`;
    const role = input.role ? ` as ${input.role}` : '';
    const text = [
      `${input.mentionerEmail} mentioned you${role} in "${input.title}" (${input.slug}).`,
      '',
      'The comment text is not included in email. Open Curio to read it:',
      input.artifactUrl,
      '',
      'You receive these because comment notifications are enabled in Settings.',
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">${escapeHtml(input.mentionerEmail)} mentioned you${escapeHtml(role)} in <strong>${escapeHtml(input.title)}</strong> (<code>${escapeHtml(input.slug)}</code>).</p><p style="margin:0 0 8px;color:#6b7280">The comment text is not included in email.</p>${button(input.artifactUrl, 'Open the thread')}`,
      'You receive these because comment notifications are enabled in Settings.',
    );
    return { to: input.to, subject, text, html, kind: 'mention_notification' };
  }

  newSession(input: { to: string; userAgent: string | null; ip: string | null; at: number }): EmailMessage {
    const subject = 'New sign-in to your Curio account';
    const when = new Date(input.at).toISOString();
    const text = [
      'A new session was created for your Curio account.',
      '',
      `Time: ${when}`,
      `Device: ${input.userAgent ?? 'unknown'}`,
      `IP: ${input.ip ?? 'unknown'}`,
      '',
      'If this was not you, revoke the session in Settings and rotate your API tokens.',
    ].join('\n');
    const html = layout(
      subject,
      `<p style="margin:0 0 8px">A new session was created for your Curio account.</p><ul style="margin:8px 0 16px;padding-left:20px"><li>Time: ${escapeHtml(when)}</li><li>Device: ${escapeHtml(input.userAgent ?? 'unknown')}</li><li>IP: ${escapeHtml(input.ip ?? 'unknown')}</li></ul><p style="margin:0;color:#6b7280">If this was not you, revoke the session in Settings and rotate your API tokens.</p>`,
      'Curio — agent artifacts platform',
    );
    return { to: input.to, subject, text, html, kind: 'new_session' };
  }
}

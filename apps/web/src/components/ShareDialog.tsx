import { useEffect, useState } from 'react';
import { CurioSelect } from './CurioSelect';
import * as Dialog from '@radix-ui/react-dialog';
import type { InviteDelivery } from '@curio/shared/schemas';
import { api, ApiError, type GrantSummary } from '../lib/api';
import { expiryBadge, expiryBadgeClass } from '../lib/expiry';

export interface ShareDialogProps {
  slug: string;
  onClose: () => void;
}

/** Access-duration presets offered by the JIT grant selector (M23). */
const DURATIONS = [
  { id: 'none', label: 'No expiry', hours: null },
  { id: '24h', label: '24 hours', hours: 24 },
  { id: '7d', label: '7 days', hours: 24 * 7 },
  { id: '30d', label: '30 days', hours: 24 * 30 },
] as const;

/** Loose email shape check for inline validation; the server remains the authority. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** AUTH-7: what the server told us about invite delivery for this deployment. */
interface DeliveryView {
  options: InviteDelivery[];
  sso_domains: string[];
  override_allowed: boolean;
}

const DELIVERY_LABELS: Record<InviteDelivery, string> = {
  sso: 'Single sign-on',
  magic_link: 'Email link',
};

/** Mirror of the server's default: SSO-only domains and SSO-only modes get the notice. */
function defaultDelivery(email: string, view: DeliveryView): InviteDelivery | null {
  if (view.options.length === 0) return null;
  const sso = view.options.includes('sso');
  const magic = view.options.includes('magic_link');
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  const ssoOnly = domain.length > 0 && view.sso_domains.includes(domain);
  if (sso && (!magic || ssoOnly)) return 'sso';
  return magic ? 'magic_link' : 'sso';
}

/** Convert a `datetime-local` value into an ISO timestamp (or null when empty). */
function customExpiryIso(value: string): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

/** Share dialog (WEB-4): invites, grant list, public link, agent share lock, capabilities. */
export function ShareDialog({ slug, onClose }: ShareDialogProps) {
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  const [publicLink, setPublicLink] = useState(false);
  const [embedEnabled, setEmbedEnabled] = useState(false);
  const [publicNoticeEnabled, setPublicNoticeEnabled] = useState(true);
  const [embedAncestors, setEmbedAncestors] = useState<string[]>([]);
  const [embedSnippet, setEmbedSnippet] = useState<string | null>(null);
  const [shareLock, setShareLock] = useState(false);
  const [proposalLock, setProposalLock] = useState(false);
  const [isTemplate, setIsTemplate] = useState(false);
  const [templateCategory, setTemplateCategory] = useState('');
  const [templateVisibility, setTemplateVisibility] = useState<'workspace' | 'shared'>('shared');
  const [artifactExpiresAt, setArtifactExpiresAt] = useState<number | null>(null);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [storageMode, setStorageMode] = useState<'shared' | 'personal' | null>(null);
  const [policyPublicLinks, setPolicyPublicLinks] = useState(false);
  // AUTH-7: delivery ceiling + SSO-only domains; `deliveryChoice` is the sharer's override.
  const [deliveryView, setDeliveryView] = useState<DeliveryView>({ options: [], sso_domains: [], override_allowed: false });
  const [deliveryChoice, setDeliveryChoice] = useState<InviteDelivery | null>(null);
  const [email, setEmail] = useState('');
  // AC-7: groups are grant principals alongside email addresses.
  const [groupName, setGroupName] = useState('');
  // Inline field validation (cleared as soon as the user edits the input).
  const [emailError, setEmailError] = useState<string | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [role, setRole] = useState('viewer');
  // M23: time-bounded (JIT) grants.
  const [duration, setDuration] = useState<string>('none');
  const [customExpiry, setCustomExpiry] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async (): Promise<void> => {
    try {
      const result = await api.sharing(slug);
      setGrants(result.grants);
      setPublicLink(result.public);
      setEmbedEnabled(result.embed_enabled);
      setPublicNoticeEnabled(result.public_notice_enabled);
      setEmbedAncestors(result.embed_allowed_origins);
      setShareLock(result.agent_share_lock);
      setProposalLock(result.agent_proposal_lock);
      setIsTemplate(result.is_template);
      setTemplateCategory(result.template_category ?? '');
      setTemplateVisibility(result.template_visibility ?? 'shared');
      setArtifactExpiresAt(result.expires_at ?? null);
      setCapabilities(result.capabilities);
      setPolicyPublicLinks(result.policy_public_links);
      setDeliveryView(result.invite_delivery ?? { options: [], sso_domains: [], override_allowed: false });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load sharing settings.');
    }
  };

  useEffect(() => {
    void refresh();
    api
      .getArtifact(slug)
      .then((artifact) => setStorageMode(artifact.storage_mode))
      .catch(() => setStorageMode(null));
  }, [slug]);

  /** Shared grant path; the access window applies to email invites and group grants alike. */
  const submitGrant = async (emails: string[], groups: string[]): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const preset = DURATIONS.find((option) => option.id === duration);
      const expiry =
        preset && preset.hours !== null
          ? { expires_in_hours: preset.hours }
          : duration === 'custom'
            ? { expires_at: customExpiryIso(customExpiry) }
            : {};
      if (duration === 'custom' && !expiry.expires_at) {
        setError('Pick a future date and time for the custom access window.');
        return;
      }
      // Only send `delivery` when the sharer actually deviated from the computed default;
      // the server treats an omitted field as "policy default".
      const fallback = emails[0] ? defaultDelivery(emails[0], deliveryView) : null;
      const delivery = deliveryChoice && deliveryChoice !== fallback ? deliveryChoice : undefined;
      const result = (await api.share(slug, emails, role, groups, expiry, delivery)) as {
        results?: { email: string; status: string; delivery?: InviteDelivery }[];
      };
      const first = result.results?.[0];
      const status = first?.status ?? 'invited';
      if (status === 'pending_confirmation') {
        setNotice('This share needs your confirmation. Review it in your Inbox to approve it.');
      } else if (status === 'blocked') {
        setNotice('The invitee’s email domain is not allowed by operator policy.');
      } else {
        const how =
          first?.delivery === 'sso'
            ? ' They sign in with single sign-on; no link was emailed.'
            : first?.delivery === 'magic_link'
              ? ' A sign-in link was emailed.'
              : '';
        setNotice(
          (preset && preset.hours !== null
            ? `Invitation ${status === 'updated' ? 'updated' : 'sent'} with a ${preset.label.toLowerCase()} access window.`
            : status === 'updated'
              ? 'Invitation updated.'
              : 'Invitation sent.') + how,
        );
      }
      setEmail('');
      setDeliveryChoice(null);
      setGroupName('');
      setCustomExpiry('');
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not share the artifact.');
    } finally {
      setBusy(false);
    }
  };

  // AUTH-7: the default follows the typed address; a selector appears only when the sharer
  // may deviate (hybrid auth, override policy on, and the domain is not SSO-only).
  const emailDefaultDelivery = defaultDelivery(email, deliveryView);
  const emailDomain = email.trim().toLowerCase().split('@')[1] ?? '';
  const emailSsoOnly = emailDomain.length > 0 && deliveryView.sso_domains.includes(emailDomain);
  const deliverySelectable = deliveryView.options.length > 1 && deliveryView.override_allowed && !emailSsoOnly;
  const deliveryHint =
    emailDefaultDelivery === null
      ? null
      : emailSsoOnly
        ? `${emailDomain} accounts sign in with single sign-on; no link is emailed.`
        : deliverySelectable
          ? null
          : emailDefaultDelivery === 'sso'
            ? 'Invitees sign in with single sign-on; no link is emailed.'
            : 'Invitees receive a single-use sign-in link by email.';

  const inviteEmail = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const value = email.trim().toLowerCase();
    if (!value) {
      setEmailError('Enter an email address.');
      return;
    }
    if (!EMAIL_RE.test(value)) {
      setEmailError('Enter a valid email address.');
      return;
    }
    await submitGrant([value], []);
  };

  const inviteGroup = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const group = groupName.trim();
    if (!group) {
      setGroupError('Enter a group name.');
      return;
    }
    await submitGrant([], [group]);
  };

  const revoke = async (grant: GrantSummary): Promise<void> => {
    try {
      if (grant.principal_kind === 'group') await api.revoke(slug, [], [grant.principal_name]);
      else await api.revoke(slug, [grant.principal]);
      await refresh();
    } catch {
      setError('Could not revoke access.');
    }
  };

  // Optimistic toggles: reflect the intent immediately, then reconcile with the server.
  const togglePublic = async (value: boolean): Promise<void> => {
    const previous = publicLink;
    setPublicLink(value);
    try {
      const result = (await api.setPublic(slug, value)) as { public?: boolean; pending_confirmation?: boolean };
      if (result.pending_confirmation) {
        setPublicLink(previous);
        setNotice('Enabling the public link needs your confirmation. Review it in your Inbox.');
      }
    } catch (err) {
      setPublicLink(previous);
      setError(err instanceof ApiError ? err.message : 'Could not update the public link.');
    }
  };

  const toggleEmbed = async (value: boolean): Promise<void> => {
    const previous = embedEnabled;
    setEmbedEnabled(value);
    try {
      const result = await api.setEmbed(slug, value);
      setEmbedAncestors(result.allowed_origins);
      if (result.embed_enabled) {
        const snippet = await api.embedSnippet(slug);
        setEmbedSnippet(snippet.snippet);
      } else {
        setEmbedSnippet(null);
      }
    } catch (err) {
      setEmbedEnabled(previous);
      setError(err instanceof ApiError ? err.message : 'Could not update embedding.');
    }
  };

  const copyEmbedSnippet = async (): Promise<void> => {
    try {
      const snippet = embedSnippet ?? (await api.embedSnippet(slug)).snippet;
      if (!snippet) {
        setError('Embedding needs RENDER_ORIGIN configured on this deployment (BASE_URL never serves executable HTML).');
        return;
      }
      setEmbedSnippet(snippet);
      await navigator.clipboard.writeText(snippet);
      setNotice('Embed snippet copied.');
    } catch {
      setError('Could not copy the embed snippet.');
    }
  };

  const toggleProposalLock = async (value: boolean): Promise<void> => {
    const previous = proposalLock;
    setProposalLock(value);
    try {
      await api.setProposalLock(slug, value);
    } catch {
      setProposalLock(previous);
      setError('Could not update the proposal lock.');
    }
  };

  const saveTemplate = async (
    value: boolean,
    category = templateCategory,
    visibility: 'workspace' | 'shared' = templateVisibility,
  ): Promise<void> => {
    const previous = { flag: isTemplate, category: templateCategory, visibility: templateVisibility };
    setIsTemplate(value);
    setTemplateCategory(value ? category : '');
    setTemplateVisibility(value ? visibility : 'shared');
    try {
      const result = await api.setTemplate(
        slug,
        value,
        value ? category || null : null,
        value ? visibility : 'shared',
      );
      setIsTemplate(result.is_template);
      setTemplateCategory(result.template_category ?? '');
      setTemplateVisibility(result.template_visibility ?? 'shared');
    } catch (err) {
      setIsTemplate(previous.flag);
      setTemplateCategory(previous.category);
      setTemplateVisibility(previous.visibility);
      setError(err instanceof ApiError ? err.message : 'Could not update the template settings.');
    }
  };

  const updateArtifactExpiry = async (choice: string): Promise<void> => {
    const previous = artifactExpiresAt;
    try {
      const input =
        choice === 'never' ? { expires_at: null } : { expires_in_hours: Number(choice) };
      const result = await api.setExpiry(slug, input);
      setArtifactExpiresAt(result.expires_at);
      setNotice(result.expires_at ? 'Updated artifact expiry.' : 'Cleared artifact expiry.');
    } catch (err) {
      setArtifactExpiresAt(previous);
      setError(err instanceof ApiError ? err.message : 'Could not update artifact expiry.');
    }
  };

  const toggleLock = async (value: boolean): Promise<void> => {
    const previous = shareLock;
    setShareLock(value);
    try {
      await api.setShareLock(slug, value);
    } catch {
      setShareLock(previous);
      setError('Could not update the share lock.');
    }
  };

  const publicLinkDisabled = !policyPublicLinks;
  const embedDisabled = !publicLink || embedAncestors.length === 0;

  return (
    <Dialog.Root
      open={true}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
        <Dialog.Content
          aria-describedby={undefined}
          className="curio-overlay-shadow fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto border border-[var(--color-line-strong)] bg-[var(--color-surface)] p-6 outline-none"
        >
          <div className="flex items-center">
            <Dialog.Title className="font-mono text-lg text-[var(--color-ink)]">
              Share artifact
            </Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="ml-auto border border-[var(--color-line)] px-2 py-1 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]">
                Close
              </button>
            </Dialog.Close>
          </div>

        {/* noValidate: an empty or malformed address must surface our inline error,
            not the browser's tooltip, so the feedback is identical in every theme. */}
        <form className="mt-4 flex flex-wrap items-end gap-2" noValidate onSubmit={(event) => void inviteEmail(event)}>
          <div className="min-w-0 flex-1">
            <label className="block text-sm font-medium" htmlFor="share-email">
              Invite by email
            </label>
            <input
              id="share-email"
              type="email"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                setEmailError(null);
              }}
              placeholder="teammate@example.com"
              aria-invalid={emailError ? true : undefined}
              aria-describedby={emailError ? 'share-email-error' : undefined}
              className={`mt-1 w-full border bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)] ${
                emailError ? 'border-[var(--color-danger)]' : 'border-[var(--color-line-strong)]'
              }`}
            />
            {emailError ? (
              <p id="share-email-error" role="alert" className="mt-1 text-xs text-[var(--color-danger)]">
                {emailError}
              </p>
            ) : null}
          </div>
          <div>
            <label className="block text-sm font-medium" htmlFor="share-role">
              Role
            </label>
            <CurioSelect
              id="share-role"
              aria-label="Role"
              value={role}
              onChange={(val) => setRole(val)}
              options={[
                { value: 'viewer', label: 'Viewer' },
                { value: 'contributor', label: 'Contributor' },
                { value: 'editor', label: 'Editor' },
                { value: 'co_owner', label: 'Co-owner' },
              ]}
              className="mt-1 min-w-[7.5rem] py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-sm font-medium" htmlFor="share-duration">
              Access duration
            </label>
            <CurioSelect
              id="share-duration"
              aria-label="Access duration"
              value={duration}
              onChange={(val) => setDuration(val)}
              data-testid="share-duration"
              options={[
                ...DURATIONS.map((option) => ({ value: option.id, label: option.label })),
                { value: 'custom', label: 'Custom date…' },
              ]}
              className="mt-1 min-w-[8.5rem] py-2 text-sm"
            />
          </div>
          {duration === 'custom' ? (
            <div>
              <label className="block text-sm font-medium" htmlFor="share-expiry">
                Expires at
              </label>
              <input
                id="share-expiry"
                type="datetime-local"
                value={customExpiry}
                onChange={(event) => setCustomExpiry(event.target.value)}
                data-testid="share-expiry-custom"
                className="mt-1 border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-2 text-sm text-[var(--color-ink)]"
              />
            </div>
          ) : null}
          {deliverySelectable ? (
            <div>
              <label className="block text-sm font-medium" htmlFor="share-delivery">
                Recipient signs in with
              </label>
              <CurioSelect
                id="share-delivery"
                aria-label="Recipient signs in with"
                value={deliveryChoice ?? emailDefaultDelivery ?? 'sso'}
                onChange={(val) => setDeliveryChoice(val as InviteDelivery)}
                data-testid="share-delivery"
                options={deliveryView.options.map((option) => ({ value: option, label: DELIVERY_LABELS[option] }))}
                className="mt-1 min-w-[9rem] py-2 text-sm"
              />
            </div>
          ) : null}
          <button type="submit" disabled={busy} className="border border-[var(--color-ink)] bg-[var(--color-ink)] px-4 py-2 text-sm font-medium text-[var(--color-ink-inverted)] hover:bg-[var(--color-ink-soft)] disabled:opacity-60">
            Invite
          </button>
        </form>
        <p className="mt-1 text-xs text-[var(--color-muted)]">
          Time-bounded grants close automatically when they expire, including any open live streams.
          {deliveryHint ? ` ${deliveryHint}` : ''}
        </p>

        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => void inviteGroup(event)}>
          <div className="min-w-0 flex-1">
            <label className="block text-sm font-medium" htmlFor="share-group">
              Share with a group
            </label>
            <input
              id="share-group"
              value={groupName}
              onChange={(event) => {
                setGroupName(event.target.value);
                setGroupError(null);
              }}
              placeholder="engineering"
              aria-invalid={groupError ? true : undefined}
              aria-describedby={groupError ? 'share-group-error' : undefined}
              className={`mt-1 w-full border bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)] ${
                groupError ? 'border-[var(--color-danger)]' : 'border-[var(--color-line-strong)]'
              }`}
            />
            {groupError ? (
              <p id="share-group-error" role="alert" className="mt-1 text-xs text-[var(--color-danger)]">
                {groupError}
              </p>
            ) : null}
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              Every current and future member of the group gets this role; removing a member revokes access
              immediately.
            </p>
          </div>
          <button type="submit" disabled={busy} className="border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60">
            Add group
          </button>
        </form>

        {notice ? <p className="mt-3 border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]">{notice}</p> : null}
        {error ? (
          <p className="mt-3 border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]" role="alert">
            {error}
          </p>
        ) : null}

        <ul className="mt-4 divide-y divide-[var(--color-line)] border border-[var(--color-line)]">
          {grants
            .filter((grant) => grant.status !== 'revoked')
            .map((grant) => {
              const badge = expiryBadge(grant.expires_at);
              return (
                <li key={grant.id} className="flex flex-wrap items-center gap-2 p-3 text-sm">
                  <span className="min-w-0 flex-1 truncate">
                    {grant.principal_kind === 'group'
                      ? `group: ${grant.principal_name}`
                      : grant.principal}
                  </span>
                  <span className="border border-[var(--color-line)] px-2 py-0.5 font-mono text-xs text-[var(--color-ink-soft)]">{grant.role}</span>
                  <span className={`border px-2 py-0.5 font-mono text-xs ${grant.status === 'active' ? 'border-[var(--color-success)] bg-[var(--color-success-soft)] text-[var(--color-success)]' : grant.status === 'expired' ? 'border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]' : 'border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]'}`}>
                    {grant.status}
                  </span>
                  {badge ? (
                    <span
                      className={`border px-2 py-0.5 font-mono text-xs ${expiryBadgeClass(badge.tone)}`}
                      title={badge.title}
                      data-testid="grant-expiry-badge"
                    >
                      {badge.label}
                    </span>
                  ) : null}
                  <button type="button" onClick={() => void revoke(grant)} className="text-xs text-[var(--color-danger)] underline">
                    Revoke
                  </button>
                </li>
              );
            })}
          {grants.length === 0 ? <li className="p-3 text-sm text-[var(--color-muted)]">Only you have access.</li> : null}
        </ul>

        <div className="mt-4 space-y-3 text-sm">
          <label className={`flex items-start gap-2 ${publicLink ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
            <input
              type="checkbox"
              checked={publicNoticeEnabled}
              disabled={!publicLink || busy}
              data-testid="public-notice-toggle"
              onChange={async (event) => {
                const next = event.target.checked;
                const previous = publicNoticeEnabled;
                setPublicNoticeEnabled(next);
                setError(null);
                try {
                  await api.setPublicNotice(slug, next);
                } catch (err) {
                  setPublicNoticeEnabled(previous);
                  setError(err instanceof ApiError ? err.message : 'Could not update the public safety notice.');
                }
              }}
              className="disabled:cursor-not-allowed"
            />
            <span>
              <span className="font-medium">Show public safety notice</span>
              <span className="block text-xs text-[var(--color-muted)]">
                Display the unverified-content and sandbox notice to visitors of this public artifact.
              </span>
            </span>
          </label>
          <label
            className={`flex items-start gap-2 ${
              publicLinkDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
            }`}
          >
            <input
              type="checkbox"
              checked={publicLink}
              disabled={publicLinkDisabled}
              onChange={(event) => void togglePublic(event.target.checked)}
              className="disabled:cursor-not-allowed"
            />
            <span>
              <span className={`font-medium ${publicLinkDisabled ? 'text-[var(--color-muted)]' : ''}`}>
                Public link
              </span>
              <span className="block text-xs text-[var(--color-muted)]">
                {policyPublicLinks
                  ? 'Anyone with the link can view the current version. Comments and downloads are limited.'
                  : 'Disabled by operator policy (POLICY_PUBLIC_LINKS=false).'}
              </span>
            </span>
          </label>
          <label
            className={`flex items-start gap-2 ${
              embedDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
            }`}
          >
            <input
              type="checkbox"
              checked={embedEnabled}
              disabled={embedDisabled}
              data-testid="embed-toggle"
              onChange={(event) => void toggleEmbed(event.target.checked)}
              className="disabled:cursor-not-allowed"
            />
            <span>
              <span className={`font-medium ${embedDisabled ? 'text-[var(--color-muted)]' : ''}`}>
                Allow embedding on approved sites
              </span>
              <span className="block text-xs text-[var(--color-muted)]">
                {embedAncestors.length === 0
                  ? 'Disabled by the operator (EMBED_FRAME_ANCESTORS is empty).'
                  : publicLink
                    ? `Widens frame-ancestors to ${embedAncestors.join(', ')} for this public artifact. Sandbox flags and CSP stay unchanged.`
                    : 'Turn on public access for this artifact first.'}
              </span>
            </span>
          </label>
          <div>
            <button
              type="button"
              disabled={!embedEnabled}
              onClick={() => void copyEmbedSnippet()}
              data-testid="embed-copy"
              className="border border-[var(--color-line)] px-3 py-1.5 text-xs text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
            >
              Copy embed snippet
            </button>
            {embedSnippet ? (
              <pre className="mt-2 max-h-32 overflow-auto bg-[var(--color-surface-weak)] p-2 font-mono text-[11px] text-[var(--color-ink)]">{embedSnippet}</pre>
            ) : null}
          </div>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={shareLock} onChange={(event) => void toggleLock(event.target.checked)} />
            <span>
              <span className="font-medium">Require confirmation for agent shares</span>
              <span className="block text-xs text-[var(--color-muted)]">
                Every agent-initiated share on this artifact creates a pending confirmation.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={proposalLock}
              data-testid="proposal-lock-toggle"
              onChange={(event) => void toggleProposalLock(event.target.checked)}
            />
            <span>
              <span className="font-medium">Require proposals for edits</span>
              <span className="block text-xs text-[var(--color-muted)]">
                Non-owner editors and agent <code className="font-mono">curio_patch</code>/<code className="font-mono">curio_update</code> calls
                are staged as proposals for owner review instead of publishing directly.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={isTemplate}
              data-testid="template-toggle"
              onChange={(event) => void saveTemplate(event.target.checked)}
            />
            <span>
              <span className="font-medium">Use as an organization template</span>
              <span className="block text-xs text-[var(--color-muted)]">
                Teammates who can read this artifact can start a new one from it under Gallery → Templates.
              </span>
            </span>
          </label>
          {isTemplate ? (
            <div className="space-y-2 border-l-2 border-[var(--color-line-strong)] pl-3">
              <div>
                <label className="block text-xs font-medium" htmlFor="template-category">
                  Template category
                </label>
                <input
                  id="template-category"
                  value={templateCategory}
                  placeholder="Runbooks"
                  onChange={(event) => setTemplateCategory(event.target.value)}
                  onBlur={() => void saveTemplate(true, templateCategory, templateVisibility)}
                  className="mt-1 w-full border border-[var(--color-line-strong)] bg-[var(--color-surface)] px-2 py-1.5 text-sm text-[var(--color-ink)]"
                  data-testid="template-category"
                />
              </div>
              <div>
                <label className="block text-xs font-medium" htmlFor="template-visibility">
                  Template visibility
                </label>
                <CurioSelect
                  id="template-visibility"
                  aria-label="Template visibility"
                  value={templateVisibility}
                  onChange={(val) => void saveTemplate(true, templateCategory, val as 'workspace' | 'shared')}
                  options={[
                    { value: 'workspace', label: 'Everyone in workspace (all signed-in users & agents)' },
                    { value: 'shared', label: 'Only people / groups shared with this template' },
                  ]}
                  className="mt-1 w-full text-sm"
                  data-testid="template-visibility-select"
                />
              </div>
            </div>
          ) : null}
          <div className="space-y-1">
            <label className="block text-xs font-medium" htmlFor="artifact-expiry-select">
              Artifact auto-expiry (TTL)
            </label>
            <div className="flex items-center gap-2">
              <CurioSelect
                id="artifact-expiry-select"
                aria-label="Artifact auto-expiry (TTL)"
                value={artifactExpiresAt ? 'custom' : 'never'}
                onChange={(val) => {
                  if (val !== 'custom') void updateArtifactExpiry(val);
                }}
                data-testid="artifact-expiry-select"
                options={[
                  ...(artifactExpiresAt
                    ? [{ value: 'custom', label: `Expires ${new Date(artifactExpiresAt).toLocaleString()}` }]
                    : []),
                  { value: 'never', label: 'Never expire' },
                  { value: '1', label: 'Expire in 1 hour' },
                  { value: '24', label: 'Expire in 24 hours' },
                  { value: '168', label: 'Expire in 7 days' },
                  { value: '720', label: 'Expire in 30 days' },
                ]}
                className="flex-1 text-sm"
              />
            </div>
          </div>
          <p className="text-xs text-[var(--color-muted)]">
            Declared capabilities: {capabilities.length > 0 ? capabilities.join(', ') : 'none'}
          </p>
          {capabilities.includes('storage') ? (
            <div
              className="border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)]"
              data-testid="storage-mode-badge"
            >
              <p className="font-medium">
                Storage: {storageMode === 'personal' ? 'personal (per viewer account)' : 'shared (one dataset for all grantees)'}
              </p>
              <p className="mt-1">
                {storageMode === 'personal'
                  ? 'Every signed-in viewer reads and writes their own namespace; viewers are prompted for consent once per artifact version.'
                  : 'Viewers can read this dataset, contributors and above can write it, and only the owner can clear it. Each viewer is prompted for consent once per version.'}
              </p>
            </div>
          ) : null}
        </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

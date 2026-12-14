import { useEffect, useRef, useState } from 'react';
import { useMediaQuery } from './Layout';
import { useWorkspaceFocus } from '../lib/workspaceFocus';
import { CurioSelect } from './CurioSelect';
import * as Dialog from '@radix-ui/react-dialog';
import type { InviteDelivery } from '@curio/shared/schemas';
import { api, ApiError, type ArtifactView, type GrantSummary } from '../lib/api';
import { expiryBadge, expiryBadgeClass } from '../lib/expiry';
// The share view reuses the review surface's shared .rs-* action shapes.
import './review.css';
import './share.css';

export interface ShareDialogProps {
  artifact: ArtifactView;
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

/** One-line explanation of what each grant actually lets the recipient do (AC-2). */
const ROLE_HINTS: Record<string, string> = {
  viewer: 'Reads the artifact, its history, diffs and comments.',
  contributor: 'Comments, downloads, exports and writes shared storage.',
  editor: 'Publishes edits, reviews proposals and can invite up to editor.',
  co_owner: 'Full control: public link, locks, grants and deletion.',
};

/** Human label for the artifact type shown in the share context header. */
const TYPE_LABELS: Record<string, string> = {
  'text/html': 'HTML',
  'application/vnd.curio.react': 'React',
  'text/markdown': 'Markdown',
  'image/svg+xml': 'SVG',
  'application/vnd.curio.mermaid': 'Mermaid',
  'application/vnd.curio.code': 'Code',
  'text/csv': 'CSV',
  'application/json': 'JSON',
  'text/plain': 'Text',
  'application/vnd.curio.slides': 'Slides',
  'application/vnd.excalidraw+json': 'Excalidraw',
  'application/vnd.curio.board+json': 'Board',
};

function typeLabel(type: string | null | undefined): string {
  if (!type) return 'Artifact';
  return TYPE_LABELS[type] ?? type;
}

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
export function ShareDialog({ artifact, onClose }: ShareDialogProps) {
  const { slug, storage_mode: storageMode } = artifact;
  const focus = useWorkspaceFocus('share-button');
  const desktop = useMediaQuery('(min-width: 920px)');
  const requestId = useRef(0);
  const [access, setAccess] = useState<'loading' | 'ready' | 'failed' | 'denied'>('loading');
  const [inherited, setInherited] = useState(false);
  const [manage, setManage] = useState(false);
  const [editorsCanInvite, setEditorsCanInvite] = useState(false);
  const [grants, setGrants] = useState<GrantSummary[]>([]);
  const [publicLink, setPublicLink] = useState(false);
  const [changingLink, setChangingLink] = useState(false);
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

  const refresh = async (keepControls = false): Promise<void> => {
    const seq = ++requestId.current;
    if (!keepControls) setAccess('loading');
    try {
      const result = await api.sharing(slug);
      if (seq !== requestId.current) return;
      if (!result.can_invite) {
        setAccess('denied');
        return;
      }
      setManage(result.can_manage === true);
      setInherited(result.inherited_access === true);
      setEditorsCanInvite(result.policy_editors_can_invite);
      if (!result.can_manage && role === 'co_owner') setRole('viewer');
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
      setAccess('ready');
    } catch {
      if (seq === requestId.current) setAccess('failed');
    }
  };

  useEffect(() => {
    void refresh();
    return () => { requestId.current += 1; };
  }, [slug]);

  /** Shared grant path; the access window applies to email invites and group grants alike. */
  const submitGrant = async (emails: string[], groups: string[]): Promise<void> => {
    if (access !== 'ready' || busy || (!manage && role === 'co_owner')) return;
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
            ? `Invitation ${status === 'updated' ? 'updated' : 'sent'} with access for ${preset.label.toLowerCase()}.`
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

  // Do not claim the link is private until the server has confirmed the change.
  const togglePublic = async (value: boolean): Promise<void> => {
    // The checkbox reflects the user's intent; the privacy summary stays unconfirmed.
    setChangingLink(true);
    setPublicLink(value);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.setPublic(slug, value);
      if (result.pending_confirmation) setNotice('Enabling the public link needs your confirmation. Review it in your Inbox.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update the public link.');
    } finally {
      await refresh(true);
      setChangingLink(false);
      setBusy(false);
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

  const publicLinkDisabled = !policyPublicLinks || busy;
  const embedDisabled = changingLink || !publicLink || embedAncestors.length === 0;
  const activeGrants = grants.filter((grant) =>
    (grant.status === 'active' || grant.status === 'pending') && (grant.expires_at === null || grant.expires_at > Date.now()));
  const workspace = isTemplate && templateVisibility === 'workspace';
  const accessLabels = [publicLink && 'Public link on', inherited && 'Inherited folder access', workspace && 'Workspace template'].filter(Boolean);
  const roleHint = role === 'editor' && !editorsCanInvite
    ? 'Publishes edits and reviews proposals. Invitations are disabled by policy.'
    : ROLE_HINTS[role] ?? ROLE_HINTS.viewer;

  return (
    <Dialog.Root
      open={true}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          aria-describedby={undefined}
          {...focus}
          data-testid="share-dialog"
          className="curio-overlay-shadow rs-share safe-bottom fixed left-1/2 top-1/2 z-50 w-[min(64rem,calc(100vw-1.5rem))] -translate-x-1/2 -translate-y-1/2 focus:outline-none"
        >
          <header className="rs-share-head">
            <div className="rs-drawer-head-text">
              <p className="rs-eyebrow">Access</p>
              <Dialog.Title className="rs-share-title">Share artifact</Dialog.Title>
              <p className="rs-share-context" data-testid="share-artifact-context">
                <strong data-testid="share-artifact-title" title={artifact.title}>{artifact.title}</strong>
                <span>{typeLabel(artifact.type)} · current v{artifact.current_version}</span>
                {access === 'ready' && (
                  <span className="rs-chip">{changingLink ? 'Updating public access…' : accessLabels.join(' · ') || 'Invite only'}</span>
                )}
              </p>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="rs-secondary" data-touch-target>
                Close
              </button>
            </Dialog.Close>
          </header>
          {access === 'loading' && <p role="status" className="p-4">Checking access…</p>}
          {access === 'denied' && <p role="alert" className="p-4">You do not have permission to invite people.</p>}
          {access === 'failed' && (
            <div className="rs-error m-4" role="alert">
              Unable to verify access. <button type="button" className="underline" onClick={() => void refresh()}>Retry</button>
            </div>
          )}
          {access === 'ready' && <>
            {error ? <p className="rs-error" role="alert">{error}</p> : notice ? <p className="rs-notice" role="status">{notice}</p> : null}
          <div className="rs-share-body curio-scrollbar">
            <div className={manage ? 'rs-share-grid' : 'rs-share-invitations'}>
              <div className="rs-share-main">
                <section className="rs-card" aria-labelledby="share-invite-heading">
                  <h2 id="share-invite-heading" className="rs-card-title">
                    Invite people
                  </h2>
                  <p className="rs-card-note">
                    Choose a role and access duration for each invitation.
                  </p>

        {/* noValidate: an empty or malformed address must surface our inline error,
            not the browser's tooltip, so the feedback is identical in every theme. */}
        <form id="share-invite-form" className="rs-invite-grid" noValidate onSubmit={(event) => void inviteEmail(event)}>
          <div className="rs-field rs-field-wide">
            <label htmlFor="share-email">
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
              autoFocus
              className={`rs-input ${emailError ? '!border-[var(--color-danger)]' : ''}`}
            />
            {emailError ? (
              <p id="share-email-error" role="alert" className="rs-hint !text-[var(--color-danger)]">
                {emailError}
              </p>
            ) : null}
          </div>
          <div className="rs-field">
            <label htmlFor="share-role">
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
                ...(manage ? [{ value: 'co_owner', label: 'Co-owner' }] : []),
              ]}
              className="w-full py-2 text-sm"
            />
          </div>
          <div className="rs-field">
            <label htmlFor="share-duration">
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
              className="w-full py-2 text-sm"
            />
          </div>
          {duration === 'custom' ? (
            <div className="rs-field rs-field-wide">
              <label htmlFor="share-expiry">
                Expires at
              </label>
              <input
                id="share-expiry"
                type="datetime-local"
                value={customExpiry}
                onChange={(event) => setCustomExpiry(event.target.value)}
                data-testid="share-expiry-custom"
                className="rs-input"
              />
            </div>
          ) : null}
          {deliverySelectable ? (
            <div className="rs-field rs-field-wide">
              <label htmlFor="share-delivery">
                Recipient signs in with
              </label>
              <CurioSelect
                id="share-delivery"
                aria-label="Recipient signs in with"
                value={deliveryChoice ?? emailDefaultDelivery ?? 'sso'}
                onChange={(val) => setDeliveryChoice(val as InviteDelivery)}
                data-testid="share-delivery"
                options={deliveryView.options.map((option) => ({ value: option, label: DELIVERY_LABELS[option] }))}
                className="w-full py-2 text-sm"
              />
            </div>
          ) : null}
        </form>
        <p className="rs-role-hint" data-testid="share-role-hint">
          <strong>{role === 'co_owner' ? 'Co-owner' : role.charAt(0).toUpperCase() + role.slice(1)}:</strong> {roleHint}
        </p>
        <div className="rs-invite-actions">
          <button
            type="submit"
            form="share-invite-form"
            disabled={busy}
            className="rs-primary"
            data-touch-target
          >
            Invite
          </button>
          <p className="rs-hint">
            Time-bounded grants close automatically when they expire, including any open live streams.
            {deliveryHint ? ` ${deliveryHint}` : ''}
          </p>
        </div>
                </section>

                <section className="rs-card" aria-labelledby="share-group-heading">
                  <h2 id="share-group-heading" className="rs-card-title">
                    Share with a group
                  </h2>
                  <p className="rs-card-note">
                    Every current and future member of the group gets this role; removing a member revokes
                    access immediately.
                  </p>
        <form className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(event) => void inviteGroup(event)}>
          <div className="rs-field flex-1">
            <label htmlFor="share-group">Group name</label>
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
              className={`rs-input ${groupError ? '!border-[var(--color-danger)]' : ''}`}
            />
            {groupError ? (
              <p id="share-group-error" role="alert" className="rs-hint !text-[var(--color-danger)]">
                {groupError}
              </p>
            ) : null}
          </div>
          <button type="submit" disabled={busy} className="rs-secondary" data-touch-target>
            Add group
          </button>
        </form>
                </section>

                <section className="rs-card" aria-labelledby="share-people-heading" data-testid="share-people">
                  <h2 id="share-people-heading" className="rs-card-title">
                    People with access
                  </h2>
                  <p className="rs-card-note">
                    {!changingLink && publicLink && 'Anyone with the link can view the current version. '}
                    {inherited && 'Access is also inherited from a folder. '}
                    {workspace && 'Signed-in workspace members can read this template. '}
                    {activeGrants.length ? 'Direct invitations and group grants are listed below.' : 'No direct invitations.'}
                  </p>
        <ul className="rs-people">
          {activeGrants.map((grant) => {
              const badge = expiryBadge(grant.expires_at);
              return (
                <li key={grant.id}>
                  <span className="rs-people-name">
                    {grant.principal_kind === 'group'
                      ? `group: ${grant.principal_name}`
                      : grant.principal}
                  </span>
                  <span className="rs-chip">{grant.role}</span>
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
                  {manage && <button type="button" onClick={() => void revoke(grant)} className="rs-revoke" data-touch-target>
                    Revoke
                  </button>}
                </li>
              );
            })}
        </ul>
                </section>
              </div>

              {manage && <aside className="rs-share-side" aria-label="Advanced access controls">
                <details className="rs-advanced" data-testid="share-advanced" open={desktop}>
                  <summary>Advanced access controls</summary>
        <div className="rs-advanced-body">
          <label className="rs-option" data-disabled={!publicLink || busy ? 'true' : 'false'}>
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
            />
            <span className="rs-option-text">
              <span className="rs-option-title">Show public safety notice</span>
              <span className="rs-option-desc">
                Display the unverified-content and sandbox notice to visitors of this public artifact.
              </span>
            </span>
          </label>
          <label className="rs-option" data-disabled={publicLinkDisabled ? 'true' : 'false'}>
            <input
              type="checkbox"
              checked={publicLink}
              disabled={publicLinkDisabled}
              onChange={(event) => void togglePublic(event.target.checked)}
            />
            <span className="rs-option-text">
              <span className="rs-option-title">Public link</span>
              <span className="rs-option-desc">
                {policyPublicLinks
                  ? 'Anyone with the link can view the current version. Comments and downloads are limited.'
                  : 'Disabled by operator policy (POLICY_PUBLIC_LINKS=false).'}
              </span>
            </span>
          </label>
          <label className="rs-option" data-disabled={embedDisabled ? 'true' : 'false'}>
            <input
              type="checkbox"
              checked={embedEnabled}
              disabled={embedDisabled}
              data-testid="embed-toggle"
              onChange={(event) => void toggleEmbed(event.target.checked)}
            />
            <span className="rs-option-text">
              <span className="rs-option-title">Allow embedding on approved sites</span>
              <span className="rs-option-desc">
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
              className="rs-secondary mt-1 text-xs"
              data-touch-target
            >
              Copy embed snippet
            </button>
            {embedSnippet ? (
              <pre className="rs-snippet">{embedSnippet}</pre>
            ) : null}
          </div>
          <label className="rs-option">
            <input type="checkbox" checked={shareLock} onChange={(event) => void toggleLock(event.target.checked)} />
            <span className="rs-option-text">
              <span className="rs-option-title">Require confirmation for agent shares</span>
              <span className="rs-option-desc">
                Every agent-initiated share on this artifact creates a pending confirmation.
              </span>
            </span>
          </label>
          <label className="rs-option">
            <input
              type="checkbox"
              checked={proposalLock}
              data-testid="proposal-lock-toggle"
              onChange={(event) => void toggleProposalLock(event.target.checked)}
            />
            <span className="rs-option-text">
              <span className="rs-option-title">Require proposals for edits</span>
              <span className="rs-option-desc">
                Non-owner editors and agent <code className="font-mono">curio_patch</code>/<code className="font-mono">curio_update</code> calls
                are staged as proposals for owner review instead of publishing directly.
              </span>
            </span>
          </label>
          <label className="rs-option">
            <input
              type="checkbox"
              checked={isTemplate}
              data-testid="template-toggle"
              onChange={(event) => void saveTemplate(event.target.checked)}
            />
            <span className="rs-option-text">
              <span className="rs-option-title">Use as an organization template</span>
              <span className="rs-option-desc">
                Teammates who can read this artifact can start a new one from it under Gallery → Templates.
              </span>
            </span>
          </label>
          {isTemplate ? (
            <div className="rs-subfield space-y-2">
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
                  className="rs-input"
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
          <div className="rs-field mt-2">
            <label htmlFor="artifact-expiry-select">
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
          <p className="rs-capabilities">
            Declared capabilities: {capabilities.length > 0 ? capabilities.join(', ') : 'none'}
          </p>
          {capabilities.includes('storage') ? (
            <div className="rs-storage" data-testid="storage-mode-badge">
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
                </details>
              </aside>}
            </div>
          </div>
          </>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

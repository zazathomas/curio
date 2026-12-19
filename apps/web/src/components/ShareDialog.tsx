import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ArrowUpRight, Lock, Send, X } from 'lucide-react';
import { CurioSelect } from './CurioSelect';
import { Avatar } from './ui';
import { ArtifactArtwork } from './LibraryArtwork';
import type { InviteDelivery } from '@curio/shared/schemas';
import type { ArtifactPreview } from '@curio/shared/preview';
import { api, ApiError, type ArtifactView, type GrantSummary } from '../lib/api';
import { expiryBadge, expiryBadgeClass } from '../lib/expiry';
// The share view reuses the review surface's shared design tokens and `.rs-*` chrome.
import './review.css';
import './share.css';

export interface ShareDialogProps {
  artifact: ArtifactView;
  onClose: () => void;
}

/**
 * Access-duration presets offered by the JIT grant selector (M23). The `'none'` preset sends no
 * JIT window, so `SharingService.grantExpiry` falls back to the workspace invite window
 * (`INVITE_EXPIRY_DAYS`, 30 days unless an operator changes it) and the new grant immediately
 * shows an `EXPIRES IN 29D` badge, so the preset must name that window rather than claim the
 * invitation never lapses. The `'unlimited'` preset sends an explicit `expires_at: null`, which
 * clears any prior deadline (or creates a grant that never lapses).
 */
const DURATIONS = [
  { id: 'none', label: 'Standard invite window', hours: null },
  { id: 'unlimited', label: 'Unlimited', hours: null },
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

/** Human label for the artifact type shown on the preview card. */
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
  'application/vnd.curio.excalidraw+json': 'Excalidraw',
  'application/vnd.curio.board+json': 'Board',
};

function typeLabel(type: string | null | undefined): string {
  if (!type) return 'Artifact';
  return TYPE_LABELS[type] ?? type;
}

/** Display name for an address: the local part's first word, capitalised. */
function personFirstName(email: string): string {
  const local = email.trim().split('@')[0] ?? email;
  const first = local.split(/[._-]+/).find((part) => part.length > 0) ?? local;
  return first.charAt(0).toUpperCase() + first.slice(1);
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

/**
 * Share view (WEB-4): invites, grant list, public link and governance.
 *
 * Rendered inline in the artifact workspace (`data-workspace-view="share"`), so the reader
 * keeps the artifact header and returns with View, Close sharing or Escape. The invitation
 * leads; public access and the remaining governance controls live in a separate collapsed
 * section that only owners/co-owners (the `manage` capability) ever receive.
 */
export function ShareDialog({ artifact, onClose }: ShareDialogProps) {
  const { slug, storage_mode: storageMode } = artifact;
  const requestId = useRef(0);
  const onCloseRef = useRef(onClose);
  const roleRef = useRef('viewer');
  const savedTemplateRef = useRef<{ category: string; visibility: 'workspace' | 'shared' }>({
    category: '',
    visibility: 'shared',
  });
  const revokingRef = useRef(new Set<string>());
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const [access, setAccess] = useState<'loading' | 'ready' | 'failed' | 'denied'>('loading');
  // The sample card paints the same inert thumbnail as the artifact's gallery card, built by the
  // server from the artifact's current version (never a generic placeholder).
  const [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [thumbnailSource, setThumbnailSource] = useState<string | null>(null);
  const [thumbnailLanguage, setThumbnailLanguage] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setThumbnailSource(null);
    api
      .artifactPreview(slug)
      .then((result) => {
        if (cancelled) return;
        setPreview(result.preview);
        setThumbnailSource(result.thumbnail_source);
        setThumbnailLanguage(result.thumbnail_language);
      })
      .catch(() => {
        /* Keep the type artwork; the preview is decorative. */
      });
    return () => {
      cancelled = true;
    };
  }, [slug, artifact.current_version]);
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
  useEffect(() => {
    roleRef.current = role;
  }, [role]);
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
      if (!result.can_manage && roleRef.current === 'co_owner') setRole('viewer');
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
      savedTemplateRef.current = {
        category: result.template_category ?? '',
        visibility: result.template_visibility ?? 'shared',
      };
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

  /* Escape returns to the artifact, exactly like the dialog this view replaced. A Radix
     popup (role/duration menus) marks the event as handled, so it closes only the popup. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A Radix popup (role/duration/delivery menus) owns Escape while it is open. Check both
      // the live menu and the event target: Radix can unmount the menu before this listener
      // runs, and closing the whole share view under it would discard the draft invitation.
      const target = event.target;
      if (document.querySelector('[role="menu"]')) return;
      if (target instanceof Element && !target.closest('.rs-share') && target !== document.body && target !== document.documentElement) {
        return;
      }
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /** Shared grant path; the access window applies to email invites and group grants alike. */
  const submitGrant = async (emails: string[], groups: string[]): Promise<void> => {
    if (access !== 'ready' || busy || (!manage && role === 'co_owner')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const preset = DURATIONS.find((option) => option.id === duration);
      const expiry: { expires_in_hours?: number | null; expires_at?: string | null } =
        duration === 'unlimited'
          ? { expires_at: null }
          : preset && preset.hours !== null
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
          (duration === 'unlimited'
            ? `Invitation ${status === 'updated' ? 'updated' : 'sent'} with unlimited access.`
            : preset && preset.hours !== null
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
    if (revokingRef.current.has(grant.id)) return;
    revokingRef.current.add(grant.id);
    setRevokingIds((prev) => new Set(prev).add(grant.id));
    setError(null);
    try {
      if (grant.principal_kind === 'group') await api.revoke(slug, [], [grant.principal_name]);
      else await api.revoke(slug, [grant.principal]);
      await refresh();
    } catch {
      setError('Could not revoke access.');
    } finally {
      revokingRef.current.delete(grant.id);
      setRevokingIds((prev) => {
        if (!prev.has(grant.id)) return prev;
        const next = new Set(prev);
        next.delete(grant.id);
        return next;
      });
    }
  };

  // Do not claim the link is private until the server has confirmed the change.
  const togglePublic = async (value: boolean): Promise<void> => {
    const previous = publicLink;
    // The checkbox reflects the user's intent; the privacy summary stays unconfirmed.
    setChangingLink(true);
    setPublicLink(value);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.setPublic(slug, value);
      if (result.pending_confirmation) {
        // Nothing changed server-side until the queued action is confirmed.
        setPublicLink(previous);
        setNotice('Enabling the public link needs your confirmation. Review it in your Inbox.');
        return;
      }
      await refresh(true);
    } catch (err) {
      setPublicLink(previous);
      setError(err instanceof ApiError ? err.message : 'Could not update the public link.');
    } finally {
      setChangingLink(false);
      setBusy(false);
    }
  };

  const fetchEmbedSnippet = async (): Promise<string | null> => {
    if (embedSnippet) return embedSnippet;
    const snippet = (await api.embedSnippet(slug)).snippet;
    if (snippet) setEmbedSnippet(snippet);
    return snippet;
  };

  const toggleEmbed = async (value: boolean): Promise<void> => {
    const previous = embedEnabled;
    setEmbedEnabled(value);
    setError(null);
    let saved = false;
    try {
      const result = await api.setEmbed(slug, value);
      saved = true;
      setEmbedEnabled(result.embed_enabled);
      setEmbedAncestors(result.allowed_origins);
      if (result.embed_enabled) {
        // The toggle already succeeded; a snippet-load failure must not roll it back.
        await fetchEmbedSnippet();
      } else {
        setEmbedSnippet(null);
      }
    } catch (err) {
      if (!saved) setEmbedEnabled(previous);
      setError(err instanceof ApiError ? err.message : 'Could not update embedding.');
    }
  };

  const copyEmbedSnippet = async (): Promise<void> => {
    try {
      const snippet = await fetchEmbedSnippet();
      if (!snippet) {
        setError('Embedding needs RENDER_ORIGIN configured on this deployment (BASE_URL never serves executable HTML).');
        return;
      }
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
      savedTemplateRef.current = {
        category: result.template_category ?? '',
        visibility: result.template_visibility ?? 'shared',
      };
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
  const activeGrants = useMemo(
    () =>
      grants.filter(
        (grant) =>
          (grant.status === 'active' || grant.status === 'pending') &&
          (grant.expires_at === null || grant.expires_at > Date.now()),
      ),
    [grants],
  );
  const workspace = isTemplate && templateVisibility === 'workspace';
  const roleHint = role === 'editor' && !editorsCanInvite
    ? 'Publishes edits and reviews proposals. Invitations are disabled by policy.'
    : ROLE_HINTS[role] ?? ROLE_HINTS.viewer;

  /* Quick picks: people already on the artifact, minus the address being typed. Inviting one
     again is how their role or access window is changed. */
  const suggestions = useMemo(() => {
    const typed = email.trim().toLowerCase();
    const seen = new Set<string>();
    return activeGrants
      .filter((grant) => grant.principal_kind === 'email')
      .map((grant) => grant.principal.trim().toLowerCase())
      .filter((address) => {
        if (!address || address === typed || seen.has(address)) return false;
        seen.add(address);
        return true;
      })
      .slice(0, 5)
      .map((address) => ({ email: address, name: personFirstName(address) }));
  }, [activeGrants, email]);

  const eyebrowLabel =
    access !== 'ready'
      ? 'Access unavailable'
      : changingLink
        ? 'Updating public access'
        : publicLink
          ? 'Public link on'
          : 'Private';
  const headNote =
    access !== 'ready'
      ? 'Access details could not be confirmed yet.'
      : changingLink
        ? 'Confirming the new public access setting…'
        : publicLink
          ? 'Anyone with the link can open this artifact.'
          : inherited
            ? 'Only invited people and everyone with folder access can open this artifact.'
            : 'Only invited people can open this artifact.';

  /* AUTH-7 delivery override: owners pick it in governance; a non-manager who may still
     override gets the same control beside the invitation instead. */
  const deliveryField = deliverySelectable ? (
    <div className="share-field share-field--wide">
      <label htmlFor="share-delivery">Recipient signs in with</label>
      <CurioSelect
        id="share-delivery"
        aria-label="Recipient signs in with"
        value={deliveryChoice ?? emailDefaultDelivery ?? 'sso'}
        onChange={(val) => setDeliveryChoice(val as InviteDelivery)}
        data-testid="share-delivery"
        options={deliveryView.options.map((option) => ({ value: option, label: DELIVERY_LABELS[option] }))}
        className="w-full text-sm"
      />
    </div>
  ) : null;

  return (
    <div className="rs-share" data-testid="share-dialog">
      <div className="shareStage">
        <div className="shareSample" data-testid="share-preview">
          <ArtifactArtwork
            artifact={{
              type: artifact.type,
              title: artifact.title,
              preview,
              slug: artifact.slug,
              current_version: artifact.current_version,
              thumbnail_source: thumbnailSource,
              thumbnail_language: thumbnailLanguage,
            }}
          />
          <h2 className="shareSample__title" title={artifact.title}>{artifact.title}</h2>
          <p className="shareSample__desc">
            {typeLabel(artifact.type)} artifact · version {artifact.current_version}
          </p>
          <button type="button" className="btn btn-soft shareSample__view" onClick={onClose} data-touch-target>
            View v{artifact.current_version}
            <ArrowUpRight aria-hidden="true" />
          </button>
        </div>

        <section className="sharing" aria-labelledby="share-view-title" data-testid="share-panel">
          <header className="shareHead">
            <div className="shareHead__text">
              <p className="eyebrow" data-testid="share-artifact-context">
                <Lock aria-hidden="true" />
                {eyebrowLabel} · v{artifact.current_version}
              </p>
              <h2 id="share-view-title" className="shareHead__title">
                Share{' '}
                <span className="shareHead__title-text" data-testid="share-artifact-title" title={artifact.title}>
                  {artifact.title}
                </span>
              </h2>
              <p className="shareHead__note">{headNote}</p>
            </div>
            <button
              type="button"
              className="btn btn-icon btn-ghost shareHead__close"
              aria-label="Close sharing"
              title="Close sharing"
              onClick={onClose}
              data-touch-target
            >
              <X aria-hidden="true" />
            </button>
          </header>

          {access === 'loading' ? (
            <p className="shareState" role="status">Checking access…</p>
          ) : null}
          {access === 'denied' ? (
            <p className="shareState" role="alert">You do not have permission to invite people.</p>
          ) : null}
          {access === 'failed' ? (
            <div className="shareState shareState--error" role="alert">
              Unable to verify access.
              <button type="button" className="shareState__retry" onClick={() => void refresh()}>Retry</button>
            </div>
          ) : null}

          {access === 'ready' ? (
            <>
              {error ? <p className="rs-error shareAlert" role="alert">{error}</p> : null}

              <div className="inviteBox">
                {/* noValidate: an empty or malformed address must surface our inline error,
                    not the browser's tooltip, so the feedback is identical in every theme. */}
                <form id="share-invite-form" className="inviteBox__form" noValidate onSubmit={(event) => void inviteEmail(event)}>
                  <div className="share-field">
                    <label htmlFor="share-email">
                      Teammate’s email
                      <span className="sr-only"> — invite by email</span>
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
                      <p id="share-email-error" role="alert" className="share-hint !text-[var(--color-danger)]">
                        {emailError}
                      </p>
                    ) : null}
                  </div>
                </form>

                {suggestions.length > 0 ? (
                  <div className="suggestions" data-testid="share-suggestions">
                    <span className="suggestions__label">Suggested</span>
                    {suggestions.map((person) => (
                      <button
                        key={person.email}
                        type="button"
                        className="suggestion"
                        title={person.email}
                        data-testid="share-suggestion"
                        onClick={() => {
                          setEmail(person.email);
                          setEmailError(null);
                        }}
                      >
                        <Avatar name={person.name} email={person.email} size={21} />
                        <span className="suggestion__name">{person.name}</span>
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="fields">
                  <div className="share-field">
                    <label htmlFor="share-role">Role</label>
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
                      className="w-full text-sm"
                    />
                  </div>
                  <div className="share-field">
                    <label htmlFor="share-duration">Access duration</label>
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
                      className="w-full text-sm"
                    />
                  </div>
                  {duration === 'custom' ? (
                    <div className="share-field share-field--wide">
                      <label htmlFor="share-expiry">Expires at</label>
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
                  {!manage ? deliveryField : null}
                </div>

                <p className="role-hint" data-testid="share-role-hint">
                  <strong>{role === 'co_owner' ? 'Co-owner' : role.charAt(0).toUpperCase() + role.slice(1)}:</strong>{' '}
                  {roleHint}
                </p>

                <button
                  type="submit"
                  form="share-invite-form"
                  disabled={busy}
                  aria-label="Invite"
                  className="btn btn-primary shareSend"
                  data-touch-target
                >
                  <Send aria-hidden="true" />
                  Send invite
                </button>
                {/* Exactly one live status line: notices, and the immutable expiry reminder. */}
                <p className="share-status" role="status">
                  {notice ?? 'Time-bounded grants close automatically when they expire, including open live streams.'}
                </p>
              </div>

              <section className="sharePeople" aria-labelledby="share-people-heading" data-testid="share-people">
                <h3 id="share-people-heading" className="shareSectionTitle">People with access</h3>
                {activeGrants.length > 0 ? (
                  <ul className="people">
                    {activeGrants.map((grant) => {
                      const badge = expiryBadge(grant.expires_at);
                      const isGroup = grant.principal_kind === 'group';
                      const personName = isGroup ? grant.principal_name : personFirstName(grant.principal);
                      return (
                        <li key={grant.id} className="person">
                          <Avatar
                            name={personName}
                            email={isGroup ? null : grant.principal}
                            size={31}
                          />
                          <div className="person__body">
                            <p className="person__name">
                              {personName}
                              {isGroup ? <span className="person__kind">group</span> : null}
                            </p>
                            <p className="person__email">{isGroup ? 'Group grant' : grant.principal}</p>
                            {badge ? (
                              <span
                                className={`person__expiry border px-2 py-0.5 font-mono text-[10px] ${expiryBadgeClass(badge.tone)}`}
                                title={badge.title}
                                data-testid="grant-expiry-badge"
                              >
                                {badge.label}
                              </span>
                            ) : null}
                          </div>
                          <span className="person__role">{grant.role.replace('_', ' ')}</span>
                          {manage ? (
                            <button
                              type="button"
                              className="person__remove"
                              aria-label={`Remove ${isGroup ? grant.principal_name : grant.principal}`}
                              title="Remove access"
                              disabled={revokingIds.has(grant.id)}
                              data-touch-target
                              onClick={() => void revoke(grant)}
                            >
                              <X aria-hidden="true" />
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="people__empty">No direct invitations. People you invite appear here.</p>
                )}
                {publicLink ? (
                  <p className="share-hint sharePeople__note">Anyone with the link can view the current version.</p>
                ) : null}
                {inherited ? (
                  <p className="share-hint sharePeople__note">Access is also inherited from a folder.</p>
                ) : null}
                {workspace ? (
                  <p className="share-hint sharePeople__note">Signed-in workspace members can read this template.</p>
                ) : null}
              </section>

              {manage ? (
                <details className="governance" data-testid="share-advanced">
                  <summary className="governance__summary">Public access &amp; governance</summary>
                  <div className="governance__body">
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
                    <div className="governance__action">
                      <button
                        type="button"
                        disabled={!embedEnabled}
                        onClick={() => void copyEmbedSnippet()}
                        data-testid="embed-copy"
                        className="btn btn-soft"
                        data-touch-target
                      >
                        Copy embed snippet
                      </button>
                      {embedSnippet ? (
                        <pre className="share-snippet">{embedSnippet}</pre>
                      ) : null}
                    </div>

                    <div className="governance__group" data-testid="share-group">
                      <h4 className="governance__title">Share with a group</h4>
                      <p className="share-hint">
                        Every current and future member of the group gets this role; removing a member revokes
                        access immediately.
                      </p>
                      <form className="governance__group-form" noValidate onSubmit={(event) => void inviteGroup(event)}>
                        <label htmlFor="share-group">Group name</label>
                        <div className="governance__group-row">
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
                          <button type="submit" disabled={busy} className="btn btn-soft" data-touch-target>
                            Add group
                          </button>
                        </div>
                        {groupError ? (
                          <p id="share-group-error" role="alert" className="share-hint !text-[var(--color-danger)]">
                            {groupError}
                          </p>
                        ) : null}
                      </form>
                    </div>

                    {deliveryField}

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
                      <div className="governance__sub">
                        <div className="share-field">
                          <label className="share-field__label" htmlFor="template-category">
                            Template category
                          </label>
                          <input
                            id="template-category"
                            value={templateCategory}
                            placeholder="Runbooks"
                            onChange={(event) => setTemplateCategory(event.target.value)}
                            onBlur={() => {
                              if (templateCategory === savedTemplateRef.current.category) return;
                              void saveTemplate(true, templateCategory, templateVisibility);
                            }}
                            className="rs-input"
                            data-testid="template-category"
                          />
                        </div>
                        <div className="share-field">
                          <label className="share-field__label" htmlFor="template-visibility">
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
                            className="w-full text-sm"
                            data-testid="template-visibility-select"
                          />
                        </div>
                      </div>
                    ) : null}
                    <div className="share-field">
                      <label htmlFor="artifact-expiry-select">Artifact auto-expiry (TTL)</label>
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
                        className="w-full text-sm"
                      />
                    </div>
                    <p className="share-capabilities">
                      Declared capabilities: {capabilities.length > 0 ? capabilities.join(', ') : 'none'}
                    </p>
                    {capabilities.includes('storage') ? (
                      <div className="share-storage" data-testid="storage-mode-badge">
                        <p className="share-storage__title">
                          Storage: {storageMode === 'personal' ? 'personal (per viewer account)' : 'shared (one dataset for all grantees)'}
                        </p>
                        <p>
                          {storageMode === 'personal'
                            ? 'Every signed-in viewer reads and writes their own namespace; viewers are prompted for consent once per artifact version.'
                            : 'Viewers can read this dataset, contributors and above can write it, and only the owner can clear it. Each viewer is prompted for consent once per version.'}
                        </p>
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}

              <Link
                to="/"
                className="btn btn-soft shareBack"
                data-testid="share-back-to-gallery"
                data-touch-target
              >
                Back to gallery
                <ArrowRight aria-hidden="true" />
              </Link>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}

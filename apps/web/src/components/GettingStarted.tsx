import { useEffect, useId, useRef, useState } from 'react';
import { CopyLinkButton } from './ui/CopyLinkButton';
import { Link } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  FilePlus2,
  GitPullRequest,
  Plug,
  Sparkles,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { api, type ArtifactSummary, type MeResponse } from '../lib/api';
import { CurioSelect } from './CurioSelect';
import { AgentSetup, Snippet } from './AgentSetup';
import { deploymentUrl, FIRST_PROMPT, SAMPLE, SAMPLE_CHANGE } from '../lib/onboarding';

const button = 'btn btn-soft';
const primary = 'btn btn-primary';

type Connection = Awaited<ReturnType<typeof api.connectionStatus>>;

/** One outstanding check per visible guide. Never infer an MCP connection from token creation. */
function useConnection(watching: boolean) {
  const [status, setStatus] = useState<Connection | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    let polls = 0;
    async function check() {
      if (document.hidden || pending) return;
      window.clearTimeout(timer);
      pending = true;
      try {
        const signal = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
          : controller.signal;
        const result = await api.connectionStatus(signal);
        if (!controller.signal.aborted) setStatus(result);
      } catch {
        if (!controller.signal.aborted) setStatus(null);
      } finally {
        pending = false;
        // Back off on a guide left open. Focus and manual checks always run immediately.
        if (watching && !controller.signal.aborted) timer = window.setTimeout(check, ++polls < 60 ? 5000 : 60_000);
      }
    }
    void check();
    document.addEventListener('visibilitychange', check, { signal: controller.signal });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [watching, attempt]);
  return { status, retry: () => setAttempt((n) => n + 1) };
}

function AccountChecks({ status }: { status: Connection | null | undefined }) {
  if (status === undefined) {
    return (
      <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-3 py-2.5 text-xs text-[var(--color-muted)]">
        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--color-info)]" aria-hidden="true" />
        <p className="m-0">Checking this account…</p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="rounded-[var(--radius-control)] border border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2.5 text-xs text-[var(--color-warning)]">
        <p className="m-0">Could not check the connection. Check your sign-in and try again.</p>
      </div>
    );
  }
  const { check, oauth_authorized: authorized } = status;
  return (
    <div className="space-y-1.5 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-3.5 py-3 text-xs">
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${check ? 'bg-[var(--color-success)]' : 'animate-pulse bg-[var(--color-warning)]'}`}
          aria-hidden="true"
        />
        <span className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-[var(--color-muted)]">
          {check ? 'Agent verified' : 'Live connection check'}
        </span>
      </div>
      <p className="m-0 text-[var(--color-ink-soft)]">{authorized ? 'OAuth authorized.' : 'No active OAuth authorization.'}</p>
      <p className="m-0 text-[var(--color-ink-soft)]">{check
        ? `MCP verified via ${check.method === 'oauth' ? 'OAuth' : 'API token'} at ${new Date(check.at).toLocaleTimeString()}.`
        : authorized ? 'Waiting for curio_whoami.' : 'Waiting for an MCP check.'}</p>
      <p className="m-0 text-[var(--color-muted)]">{!check ? 'Publishing access not checked.' : check.can_create
        ? 'Curio permits new artifacts with the checked credential. Host policies may still restrict tools.'
        : 'This credential cannot create new artifacts. Check curio:write and artifact restrictions.'}</p>
    </div>
  );
}

interface Progress {
  slug: string;
  open: boolean;
  reviewed: boolean;
  invited: boolean;
  failed: boolean;
}

function Review({ path, base, progress, next }: {
  path: string;
  base: string | null;
  progress: Progress | undefined;
  next: () => void;
}) {
  return (
    <>
      {progress?.reviewed ? (
        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          <Check className="curio-check-pop h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="m-0 font-medium">A review decision was recorded.</p>
        </div>
      ) : null}
      {progress?.open ? (
        <p className="m-0 text-[var(--color-ink-soft)]">Compare the suggestion with the current version. Merge it to publish a new version, or reject it to keep the original. Return to Owned to continue.</p>
      ) : !progress?.reviewed && base ? (
        <p className="m-0 text-[var(--color-ink-soft)]">Give this prompt to your agent, then open Proposals to compare the change before publishing.</p>
      ) : null}
      {base ? (
        <Snippet label="Ask an agent for a change"
          value={`Read ${base}${path} with curio_get. Use curio_propose to suggest one improvement. Do not publish or share.`} />
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <Link className={primary} to={`${path}?proposals=1`}>
          Open proposals
          <ArrowRight aria-hidden="true" />
        </Link>
        <button type="button" className={button} onClick={next}>Continue to sharing</button>
      </div>
    </>
  );
}

function Invite({ path, invited, dismiss }: { path: string; invited: boolean; dismiss: () => void }) {
  return (
    <>
      {invited ? (
        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          <Check className="curio-check-pop h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="m-0 font-medium">This artifact has an active or pending invitation.</p>
        </div>
      ) : (
        <p className="m-0 text-[var(--color-ink-soft)]">Sharing is optional. In Share, enter a teammate’s email and choose a role. Use Viewer if they only need to read.</p>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        <Link className={button} to={`${path}?share=1`}>Open sharing</Link>
        <button type="button" className={primary} onClick={dismiss}>
          <Check aria-hidden="true" />
          Finish guide
        </button>
      </div>
    </>
  );
}

interface GuideProps {
  user: NonNullable<MeResponse['user']>;
  baseUrl: string | undefined;
  items: ArtifactSummary[];
  refresh: () => Promise<void>;
  remember: () => void;
  dismiss: () => void;
  /** Deep link: start on this step (`?step=connect|publish|review|invite`). */
  initialStep?: number | null | undefined;
  /** Called whenever the visible step changes, so the URL can follow. */
  onStepChange?: ((step: number) => void) | undefined;
}

const STEPS: readonly { label: string; hint: string; icon: LucideIcon }[] = [
  { label: 'Connect an agent', hint: 'Link MCP or skip ahead', icon: Plug },
  { label: 'Publish your first artifact', hint: 'Prompt or create sample', icon: FilePlus2 },
  { label: 'Review a change', hint: 'Compare before merging', icon: GitPullRequest },
  { label: 'Invite a teammate', hint: 'Private role-based share', icon: Users },
];

export default function GettingStarted({ user, baseUrl, items, refresh, remember, dismiss, initialStep, onStepChange }: GuideProps) {
  const heading = useId();
  const base = deploymentUrl(baseUrl);
  const targetKey = `curio:setup-target:${user.id}`;
  const [selected, setSelected] = useState(() => {
    try { return localStorage.getItem(targetKey); } catch { return null; }
  });
  // Local preferences may only select a currently authorized Owned result.
  const target = items.find((item) => item.slug === selected) ?? items[0];
  const slug = target?.slug;
  const [step, setStep] = useState(() => initialStep ?? (slug ? 2 : 0));
  const onStepChangeRef = useRef(onStepChange);
  onStepChangeRef.current = onStepChange;
  useEffect(() => {
    onStepChangeRef.current?.(step);
  }, [step]);
  const { status, retry } = useConnection(step === 0);
  const [progress, setProgress] = useState<Progress>();
  const [busy, setBusy] = useState(false);
  const [justCreated, setJustCreated] = useState(false);
  const [error, setError] = useState('');
  const previousSlug = useRef(slug);
  const mounted = useRef(false);
  const panelTitle = useRef<HTMLHeadingElement>(null);
  const panelScroll = useRef<HTMLDivElement>(null);
  const previousStep = useRef(step);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (step === previousStep.current) return;
    // `preventScroll` keeps the heading focus from scrolling the freshly animated pane mid-transition.
    panelTitle.current?.focus({ preventScroll: true });
    if (panelScroll.current) panelScroll.current.scrollTop = 0;
    previousStep.current = step;
  }, [step]);

  const current = progress?.slug === slug ? progress : undefined;
  const done = [Boolean(status?.check), Boolean(slug), Boolean(current?.reviewed), Boolean(current?.invited)];
  const completedCount = done.filter(Boolean).length;
  const progressPct = Math.round((completedCount / STEPS.length) * 100);
  const path = `/a/${encodeURIComponent(slug ?? '')}`;

  function choose(value: string) {
    setSelected(value);
    try { localStorage.setItem(targetKey, value); } catch { /* In-memory only. */ }
  }

  useEffect(() => {
    if (!previousSlug.current && slug) setStep(2);
    previousSlug.current = slug;
    if (!slug) return;
    let stale = false;
    void Promise.allSettled([api.proposals(slug, 'all'), api.sharing(slug)]).then(([reviews, sharing]) => {
      if (stale) return;
      setProgress({
        slug,
        open: reviews.status === 'fulfilled' && reviews.value.proposals.some((p) => p.status === 'open'),
        reviewed: reviews.status === 'fulfilled' && reviews.value.proposals.some((p) => p.status === 'merged' || p.status === 'rejected'),
        invited: sharing.status === 'fulfilled' && sharing.value.grants.some((g) =>
          (g.status === 'active' || g.status === 'pending') && (g.expires_at === null || g.expires_at > Date.now())),
        failed: reviews.status === 'rejected' || sharing.status === 'rejected',
      });
    });
    return () => { stale = true; };
  }, [slug, items]);

  useEffect(() => {
    if (step !== 1 || busy) return;
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [step, busy, refresh]);

  async function createSample() {
    setBusy(true);
    setError('');
    remember();
    try {
      const created = await api.createArtifact(SAMPLE);
      choose(created.slug);
      setJustCreated(true);
      try {
        await api.createProposal(created.slug, { ...SAMPLE_CHANGE, base_version: created.version });
      } catch {
        setError('Your sample was saved. Check Proposals before asking your agent to suggest a change.');
      }
    } catch {
      setError('Could not confirm creation. Check Owned before trying again.');
    } finally {
      // Never let a late sample response replace another tab's results with Owned.
      if (mounted.current) await refresh();
      if (mounted.current) setBusy(false);
    }
  }

  const activeMeta = STEPS[step] ?? STEPS[0]!;
  const ActiveIcon = activeMeta.icon;

  return (
    <Dialog.Root
      open={true}
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="curio-overlay-in fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px]" />
        <Dialog.Content
          aria-labelledby={heading}
          aria-describedby={undefined}
          data-testid="getting-started-modal"
          className="curio-card curio-overlay-shadow curio-dialog-pop fixed left-1/2 top-1/2 z-50 flex max-h-[min(88dvh,42rem)] w-[min(52rem,calc(100vw-1.5rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden border border-[var(--color-line-strong)] bg-[var(--color-surface)] text-sm text-[var(--color-ink)] outline-none md:h-[min(82dvh,40rem)]"
        >
          <section aria-labelledby={heading} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Modal header + animated progress bar */}
            <header className="flex items-center justify-between gap-3 border-b border-[var(--color-line)] bg-[var(--color-surface-elevated)] px-5 py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--radius-control)] bg-[var(--color-primary)] text-[var(--color-on-primary)]">
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <Dialog.Title asChild>
                    <h2 id={heading} className="m-0 text-base font-semibold tracking-[-0.02em] text-[var(--color-ink)]">
                      Getting started
                    </h2>
                  </Dialog.Title>
                  <p className="m-0 text-xs text-[var(--color-muted)]">
                    Your workspace is ready · {completedCount} of {STEPS.length} complete
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
              <CopyLinkButton compact label="Copy link to this step" testId="getting-started-copy-link" />
              <button
                type="button"
                onClick={dismiss}
                aria-label="Hide guide"
                title="Hide guide (Esc)"
                data-testid="getting-started-close"
                className="btn btn-ghost btn-icon shrink-0 text-[var(--color-muted)] hover:text-[var(--color-ink)]"
              >
                <X aria-hidden="true" />
              </button>
              </div>
            </header>

            {/* Smooth animated progress strip */}
            <div className="h-1 w-full bg-[var(--color-surface-weak)]" aria-hidden="true">
              <div
                className="h-full bg-[var(--color-primary)] transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{ width: `${Math.max(progressPct, ((step + 1) / STEPS.length) * 20)}%` }}
              />
            </div>

            {/* Interactive two-column wizard body */}
            <div className="curio-scrollbar grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[16.5rem_minmax(0,1fr)] md:overflow-hidden">
              <div className="border-b border-[var(--color-line)] bg-[var(--color-surface-weak)] p-3.5 md:min-h-0 md:overflow-y-auto md:border-b-0 md:border-r">
                <ol className="space-y-1.5">
                  {STEPS.map((entry, index) => {
                    const isCurrent = step === index;
                    const isDone = done[index];
                    return (
                      <li key={entry.label}>
                        <button
                          type="button"
                          aria-current={isCurrent ? 'step' : undefined}
                          disabled={busy}
                          onClick={() => {
                            remember();
                            setStep(index);
                          }}
                          className={`group flex w-full items-start gap-2.5 rounded-[var(--radius-control)] border px-2.5 py-2.5 text-left font-medium transition-colors duration-150 ${
                            isCurrent
                              ? 'border-[var(--color-accent)] bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[inset_3px_0_0_var(--color-primary)]'
                              : 'border-transparent text-[var(--color-ink-soft)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]'
                          }`}
                        >
                          <span
                            className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full font-mono text-[11px] transition-colors ${
                              isDone
                                ? 'curio-check-pop bg-[var(--color-success-soft)] text-[var(--color-success)]'
                                : isCurrent
                                  ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)]'
                                  : 'border border-[var(--color-line-strong)] text-[var(--color-muted)]'
                            }`}
                          >
                            {isDone ? (
                              <>
                                <Check size={12} aria-hidden="true" />
                                <span className="sr-only">Done: </span>
                              </>
                            ) : (
                              <span aria-hidden="true">{index + 1}</span>
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-[13px] leading-snug">{entry.label}</span>
                            <span className="mt-0.5 block text-[11px] font-normal text-[var(--color-muted)]">
                              {entry.hint}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              </div>

              <div
                key={step}
                ref={panelScroll}
                className="curio-step-enter flex min-h-0 min-w-0 flex-col justify-between gap-4 overflow-y-auto p-5 leading-6 [overflow-wrap:anywhere] [scrollbar-gutter:stable] md:p-6"
              >
                <div className="space-y-3.5">
                  <div className="flex items-center gap-2">
                    <span className="eyebrow">
                      <ActiveIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      Step {step + 1} of {STEPS.length}
                    </span>
                  </div>
                  <h3 ref={panelTitle} tabIndex={-1} className="m-0 text-lg font-semibold tracking-[-0.03em] text-[var(--color-ink)] outline-none">
                    {activeMeta.label}
                  </h3>

                  {step === 0 ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className={button} onClick={() => { remember(); setStep(1); }}>
                          Continue without an agent
                        </button>
                      </div>
                      {base ? <AgentSetup base={base} email={user.email} userId={user.id} /> : <p className="m-0">Server URL unavailable. Reload to retry or try the sample without an agent.</p>}
                      <div role="status" className="min-h-[4.5rem]"><AccountChecks status={status} /></div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <button type="button" className={button} onClick={retry}>Check again</button>
                        <button type="button" className={primary} onClick={() => { remember(); setStep(1); }}>
                          Continue to publishing
                          <ArrowRight aria-hidden="true" />
                        </button>
                      </div>
                    </>
                  ) : null}

                  {step === 1 ? (
                    <>
                      <Snippet label="First prompt for your agent" value={FIRST_PROMPT} />
                      {!target ? <p className="m-0 text-[var(--color-ink-soft)]">Or create a private Markdown release brief with a suggested change. Nothing is shared or merged.</p> : null}
                      {justCreated && target ? (
                        <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-success)] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
                          <Check className="curio-check-pop h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>Created <strong>{target.title}</strong> with a staged change ready to review.</span>
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2 pt-1">
                        {!target ? (
                          <button type="button" className={primary} disabled={busy} onClick={() => void createSample()}>
                            {busy ? 'Creating…' : 'Create private sample'}
                          </button>
                        ) : null}
                        <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>Check for artifacts</button>
                        {target ? (
                          <button type="button" className={primary} onClick={() => setStep(2)}>
                            Continue to review
                            <ArrowRight aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    </>
                  ) : null}

                  {step >= 2 && !target ? (
                    <button type="button" className={button} disabled={busy} onClick={() => setStep(1)}>
                      Publish an artifact first
                    </button>
                  ) : null}

                  {step >= 2 && target ? (
                    <>
                      {items.length > 1 ? (
                        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-muted)]">
                          <span>Recent owned artifacts</span>
                          <CurioSelect aria-label="Recent owned artifacts" className="max-w-full" value={target.slug} onChange={choose}
                            options={items.map((item) => ({ value: item.slug, label: item.title }))} />
                        </div>
                      ) : null}
                      <Link
                        className="inline-flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface-weak)] px-3 py-2 font-mono text-xs text-[var(--color-ink)] underline underline-offset-4 hover:border-[var(--color-accent)]"
                        to={path}
                      >
                        {target.title} · v{target.current_version}
                      </Link>
                      {step === 2 ? (
                        <Review key={slug} path={path} base={base} progress={current} next={() => setStep(3)} />
                      ) : (
                        <Invite path={path} invited={Boolean(current?.invited)} dismiss={dismiss} />
                      )}
                      {current?.failed ? (
                        <button type="button" className={button} onClick={() => void refresh()}>
                          Could not load progress. Retry
                        </button>
                      ) : null}
                    </>
                  ) : null}

                  {error ? <p role="alert" className="m-0 rounded-[var(--radius-control)] border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{error}</p> : null}
                </div>

                {/* Footer step navigation */}
                <footer className="flex items-center justify-between border-t border-[var(--color-line)] pt-3">
                  <button
                    type="button"
                    className="btn btn-ghost text-xs text-[var(--color-muted)]"
                    disabled={step === 0 || busy}
                    onClick={() => setStep((currentStep) => Math.max(0, currentStep - 1))}
                  >
                    <ArrowLeft aria-hidden="true" />
                    Previous
                  </button>
                  <span className="font-mono text-[11px] text-[var(--color-muted)]">
                    {step + 1} / {STEPS.length}
                  </span>
                  {step < STEPS.length - 1 ? (
                    <button
                      type="button"
                      className="btn btn-ghost text-xs text-[var(--color-accent)]"
                      disabled={busy}
                      onClick={() => {
                        remember();
                        setStep((currentStep) => Math.min(STEPS.length - 1, currentStep + 1));
                      }}
                    >
                      Next
                      <ArrowRight aria-hidden="true" />
                    </button>
                  ) : (
                    <button type="button" className="btn btn-ghost text-xs text-[var(--color-accent)]" onClick={dismiss}>
                      Done
                    </button>
                  )}
                </footer>
              </div>
            </div>
          </section>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

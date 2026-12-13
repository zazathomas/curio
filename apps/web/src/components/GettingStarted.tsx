import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check } from 'lucide-react';
import { api, type ArtifactSummary, type MeResponse } from '../lib/api';
import { CurioSelect } from './CurioSelect';
import { AgentSetup, Snippet } from './AgentSetup';
import { deploymentUrl, FIRST_PROMPT, SAMPLE, SAMPLE_CHANGE } from '../lib/onboarding';

const button = 'inline-flex items-center justify-center gap-2 border border-[var(--color-line)] px-3 py-2 text-sm hover:bg-[var(--color-surface-hover)]';
const primary = 'inline-flex items-center justify-center bg-[var(--color-ink)] px-4 py-2 font-medium text-[var(--color-ink-inverted)]';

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
  if (status === undefined) return <p>Checking this account…</p>;
  if (!status) return <p>Could not check the connection. Check your sign-in and try again.</p>;
  const { check, oauth_authorized: authorized } = status;
  return (
    <div className="space-y-1">
      <p>{authorized ? 'OAuth authorized.' : 'No active OAuth authorization.'}</p>
      <p>{check
        ? `MCP verified via ${check.method === 'oauth' ? 'OAuth' : 'API token'} at ${new Date(check.at).toLocaleTimeString()}.`
        : authorized ? 'Waiting for curio_whoami.' : 'Waiting for an MCP check.'}</p>
      <p>{!check ? 'Publishing access not checked.' : check.can_create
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
      {progress?.reviewed ? <p>A review decision was recorded.</p> : null}
      {progress?.open ? (
        <p>Compare the suggestion with the current version. Merge it to publish a new version, or reject it to keep the original. Return to Owned to continue.</p>
      ) : !progress?.reviewed && base ? (
        <p>Give this prompt to your agent, then open Proposals to compare the change before publishing.</p>
      ) : null}
      {base ? (
        <Snippet label="Ask an agent for a change"
          value={`Read ${base}${path} with curio_get. Use curio_propose to suggest one improvement. Do not publish or share.`} />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Link className={primary} to={`${path}?proposals=1`}>Open proposals</Link>
        <button type="button" className={button} onClick={next}>Continue to sharing</button>
      </div>
    </>
  );
}

function Invite({ path, invited, dismiss }: { path: string; invited: boolean; dismiss: () => void }) {
  return (
    <>
      <p>{invited ? 'This artifact has an active or pending invitation.' : 'Sharing is optional. In Share, enter a teammate’s email and choose a role. Use Viewer if they only need to read.'}</p>
      <div className="flex flex-wrap gap-2">
        <Link className={button} to={`${path}?share=1`}>Open sharing</Link>
        <button type="button" className={primary} onClick={dismiss}>Finish guide</button>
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
}

const steps = ['Connect an agent', 'Publish your first artifact', 'Review a change', 'Invite a teammate'];

export default function GettingStarted({ user, baseUrl, items, refresh, remember, dismiss }: GuideProps) {
  const heading = useId();
  const base = deploymentUrl(baseUrl);
  const targetKey = `curio:setup-target:${user.id}`;
  const [selected, setSelected] = useState(() => {
    try { return localStorage.getItem(targetKey); } catch { return null; }
  });
  // Local preferences may only select a currently authorized Owned result.
  const target = items.find((item) => item.slug === selected) ?? items[0];
  const slug = target?.slug;
  const [step, setStep] = useState(slug ? 2 : 0);
  const { status, retry } = useConnection(step === 0);
  const [progress, setProgress] = useState<Progress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const previousSlug = useRef(slug);
  const mounted = useRef(false);
  const panelTitle = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (step !== previousStep.current) panelTitle.current?.focus();
    previousStep.current = step;
  }, [step]);
  const current = progress?.slug === slug ? progress : undefined;
  const done = [Boolean(status?.check), Boolean(slug), current?.reviewed, current?.invited];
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

  return (
    <section aria-labelledby={heading} className="curio-card grid min-w-0 border border-[var(--color-line)] bg-[var(--color-surface)] text-sm text-[var(--color-ink)] md:grid-cols-[16rem_minmax(0,1fr)]">
      <div className="bg-[var(--color-surface-weak)] p-4">
        <h2 id={heading} className="font-mono text-lg">Getting started</h2>
        <p className="mb-4 mt-1 text-[var(--color-muted)]">Your workspace is ready.</p>
        <ol className="space-y-1">
          {steps.map((label, index) => (
            <li key={label}>
              <button type="button" aria-current={step === index ? 'step' : undefined} disabled={busy}
                className="flex w-full items-center gap-2 px-2 py-2.5 text-left hover:bg-[var(--color-surface-hover)] aria-[current=step]:bg-[var(--color-surface)] aria-[current=step]:font-semibold"
                onClick={() => { remember(); setStep(index); }}>
                {done[index] ? <><Check className="shrink-0 text-[var(--color-success)]" size={16} aria-hidden="true" /><span className="sr-only">Done: </span></> : <span className="w-4 shrink-0 text-center font-mono" aria-hidden="true">{index + 1}</span>}
                {label}
              </button>
            </li>
          ))}
        </ol>
      </div>
      <div className="min-w-0 space-y-3 p-4 leading-6 [overflow-wrap:anywhere] md:p-6">
        <h3 ref={panelTitle} tabIndex={-1} className="text-base font-semibold">{steps[step]}</h3>
        {step === 0 ? (
          <>
            <button type="button" className={button} onClick={() => { remember(); setStep(1); }}>
              Continue without an agent
            </button>
            {base ? <AgentSetup base={base} email={user.email} userId={user.id} /> : <p>Server URL unavailable. Reload to retry or try the sample without an agent.</p>}
            <div role="status"><AccountChecks status={status} /></div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} onClick={retry}>Check again</button>
              <button type="button" className={primary} onClick={() => { remember(); setStep(1); }}>Continue to publishing</button>
            </div>
          </>
        ) : null}
        {step === 1 ? (
          <>
            <Snippet label="First prompt for your agent" value={FIRST_PROMPT} />
            {!target ? <p>Or create a private Markdown release brief with a suggested change. Nothing is shared or merged.</p> : null}
            <div className="flex flex-wrap gap-2">
              {!target ? <button type="button" className={primary} disabled={busy} onClick={() => void createSample()}>{busy ? 'Creating…' : 'Create private sample'}</button> : null}
              <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>Check for artifacts</button>
              {target ? <button type="button" className={primary} onClick={() => setStep(2)}>Continue to review</button> : null}
            </div>
          </>
        ) : null}
        {step >= 2 && !target ? <button type="button" className={button} disabled={busy} onClick={() => setStep(1)}>Publish an artifact first</button> : null}
        {step >= 2 && target ? (
          <>
            {items.length > 1 ? (
              <div className="flex flex-wrap items-center gap-2">Recent owned artifacts
                <CurioSelect aria-label="Recent owned artifacts" className="max-w-full" value={target.slug} onChange={choose}
                  options={items.map((item) => ({ value: item.slug, label: item.title }))} />
              </div>
            ) : null}
            <Link className="underline underline-offset-4" to={path}>{target.title} · v{target.current_version}</Link>
            {step === 2 ? (
              <Review key={slug} path={path} base={base} progress={current} next={() => setStep(3)} />
            ) : (
              <Invite path={path} invited={Boolean(current?.invited)} dismiss={dismiss} />
            )}
            {current?.failed ? <button type="button" className={button} onClick={() => void refresh()}>Could not load progress. Retry</button> : null}
          </>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
    </section>
  );
}

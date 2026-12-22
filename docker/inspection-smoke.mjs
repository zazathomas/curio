// Piped to Node in the isolated container; use only the image's packaged dependencies.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#ffffff}
#swatch{position:absolute;left:20px;top:20px;width:60px;height:60px;background:#ff0055}
</style></head><body><div id="swatch"></div>
<img src="https://smoke-secret.invalid/private.png" alt="">
<script>fetch("https://smoke-secret.invalid/leak").catch(() => {});</script>
</body></html>`;

export function fixture() {
  return {
    job_id: randomUUID(),
    source: {
      provenance: { source_kind: 'draft', content_sha256: createHash('sha256').update('single\n').update(html).digest('hex') },
      type: 'text/html', title: 'Inspection smoke fixture', content: html,
    },
    options: {
      viewport: 'desktop', theme: 'light', capture: { mode: 'viewport', format: 'png' },
      steps: [{ action: 'wait_for', timeout_ms: 750 }], deadline_ms: 15000,
    },
  };
}

// The queue client already enforces the direct schema, job ID and full image decode.
// Additionally bind the returned content to this exact fixture, not just a valid PNG.
export async function checkCapture(result, job, sharp) {
  if (result.status !== 'ok') throw new Error(`capture unavailable: ${result.error?.code ?? 'invalid result'}`);
  if (result.job_id !== job.job_id || result.captures.length !== 1 ||
      !isDeepStrictEqual(result.provenance, job.source.provenance)) throw new Error('unexpected inspection result');
  if (JSON.stringify(result).includes('smoke-secret.invalid') ||
      !result.diagnostics.capability_limitations.includes('external_network_blocked')) throw new Error('unsafe diagnostics');
  const [capture] = result.captures;
  if (capture.kind !== 'initial' || capture.viewport !== 'desktop' || capture.theme !== 'light' ||
      capture.mime !== 'image/png' || capture.width !== 1280 || capture.height !== 800) throw new Error('wrong capture');
  const { data, info } = await sharp(Buffer.from(capture.data_base64, 'base64'), {
    failOn: 'warning', limitInputPixels: 1280 * 800,
  }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => data.readUInt32BE((y * info.width + x) * 4);
  if (info.width !== 1280 || info.height !== 800 || info.channels !== 4 ||
      pixel(50, 50) !== 0xff0055ff || pixel(90, 50) !== 0xffffffff || pixel(640, 400) !== 0xffffffff) {
    throw new Error('fixture pixels do not match');
  }
}

function processes() {
  const rows = [];
  for (const name of readdirSync('/proc').filter((s) => /^\d+$/.test(s))) {
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      const field = (key) => status.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'))?.[1];
      rows.push({ pid: Number(name), args, filters: Number(field('Seccomp_filters')), seccomp: Number(field('Seccomp')),
        noNewPrivs: Number(field('NoNewPrivs')), depth: field('NSpid')?.trim().split(/\s+/).length });
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  return rows;
}

// Chromium rewrites renderer argv into one space-joined element in /proc, so match tokens,
// not array elements.
function argTokens(p) {
  return p.args.flatMap((arg) => arg.split(/\s+/).filter(Boolean));
}

function hasArg(p, expected) {
  return argTokens(p).includes(expected);
}

export function sandboxActive(rows, baseline) {
  const browser = rows.find((p) => hasArg(p, '--remote-debugging-pipe') &&
    !argTokens(p).some((arg) => arg.startsWith('--type=')));
  const renderers = rows.filter((p) => hasArg(p, '--type=renderer'));
  for (const p of [browser, ...renderers]) {
    if (p && argTokens(p).some((arg) =>
      /^--(?:no-sandbox|disable-(?:seccomp-filter|namespace|setuid|gpu)-sandbox|single-process)(?:=|$)/.test(arg))) {
      throw new Error('Chromium sandbox disabled');
    }
  }
  // Container seccomp alone is not enough: look for Chromium's additional BPF
  // filter and nested PID namespace after renderer startup.
  return !!browser && renderers.length > 0 && renderers.every((p) => p.noNewPrivs === 1 && p.seccomp === 2 &&
    p.filters > baseline.filters && p.depth > baseline.depth);
}

async function smoke() {
  const { InspectionQueueService } = await import('/app/dist/services/inspectionQueue.js');
  const { default: sharp } = await import('sharp');
  const queue = new InspectionQueueService({ config: {
    INSPECTION_ENABLED: true, INSPECTION_QUEUE_DIR: '/data/inspection-queue',
  } });
  if (readFileSync('/proc/1/comm', 'utf8').trim() !== 'dumb-init') throw new Error('missing PID 1 reaper');
  const initial = processes();
  const baseline = initial.find((p) => p.pid === process.pid);
  const idle = () => processes().every((p) => initial.some((i) => i.pid === p.pid));
  // Kill just the detached job leader twice, leaving live Chromium descendants.
  // Require complete reaping each time and then a successful capture by the same daemon.
  for (const interrupt of [true, true, false]) {
    const job = fixture();
    const pending = queue.execute(job);
    let observed = false;
    const finished = pending.then(() => true);
    while (!(await Promise.race([finished, delay(35, false)]))) {
      const rows = processes();
      if (!sandboxActive(rows, baseline) || observed) continue;
      const child = rows.find((p) => hasArg(p, '--child'));
      if (!child) continue;
      observed = true;
      if (interrupt) process.kill(child.pid, 'SIGKILL');
    }
    const result = await pending;
    if (!observed) throw new Error('did not observe sandboxed Chromium');
    if (interrupt) {
      if (result.error?.code !== 'renderer_crashed') throw new Error('unexpected termination result');
    } else await checkCapture(result, job, sharp);
    for (let i = 0; i < 40 && !idle(); i++) await delay(50);
    if (!idle()) throw new Error('worker retained descendants or zombies');
    if (readdirSync('/tmp/curio-inspection-1000').length) throw new Error('worker retained browser workspace');
  }
}

if (process.argv[1] === '-') await smoke();

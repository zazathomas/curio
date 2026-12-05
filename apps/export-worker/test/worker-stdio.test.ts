/**
 * Stdin/stdout job protocol of the worker entry (`node apps/export-worker/src/index.ts`).
 *
 * stdout is an asynchronous pipe on macOS, so a result that exceeds the OS pipe buffer (64 KiB)
 * was truncated whenever the process exited before the write drained. The server then rejected
 * the job as an unreadable result, which made every PDF/PNG export of a real page fail on macOS
 * even though small results (DOCX of a short note, a bulk ZIP) went through.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExportResultMessage } from '@curio/shared';

const ENTRY = path.resolve(process.cwd(), 'apps/export-worker/src/index.ts');
const JOB_ID = '7c3a9e1f-2b4d-4c6e-8a90-123456789abc';
/** macOS pipe buffer size; Linux and Windows differ, so the test result must clear it comfortably. */
const PIPE_BUFFER_BYTES = 65_536;

interface WorkerExit {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run one job through the real stdin/stdout protocol, exactly as the server's process mode does. */
function runWorker(stdin: string): Promise<WorkerExit> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=512', '--import', 'tsx', ENTRY], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }),
    );
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
  });
}

describe('export worker stdin/stdout protocol', () => {
  it('delivers a result larger than the OS pipe buffer intact', async () => {
    // Enough distinct text for a PDF several times the pipe buffer once base64-encoded.
    const paragraphs = Array.from(
      { length: 3000 },
      (_, index) => `<p style="padding:12px;font-size:20px">Paragraph ${index} lorem ipsum dolor sit amet consectetur ${index * 7919}</p>`,
    ).join('');
    const job = {
      job_id: JOB_ID,
      format: 'pdf',
      artifacts: [
        {
          slug: 'pipe-buffer-7f3a',
          title: 'Pipe buffer',
          type: 'text/html',
          version: 1,
          content: '',
          rendered_html: `<!doctype html><html><head><meta charset="utf-8"><style>body { color: #111827 }</style></head><body>${paragraphs}</body></html>`,
        },
      ],
      options: { pdf: { layout: 'continuous' } },
    };

    const { code, stdout, stderr } = await runWorker(JSON.stringify(job));

    expect(code, stderr).toBe(0);
    expect(stdout.length).toBeGreaterThan(PIPE_BUFFER_BYTES);
    const result = JSON.parse(stdout) as ExportResultMessage;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.job_id).toBe(JOB_ID);
    expect(result.filename).toBe('pipe-buffer-7f3a-v1.pdf');
    const pdf = Buffer.from(result.data_base64, 'base64');
    expect(pdf.subarray(0, 4).toString('latin1')).toBe('%PDF');
  });

  it('reports unreadable stdin as an invalid_job result instead of crashing', async () => {
    const { code, stdout } = await runWorker('not json');
    expect(code).toBe(0);
    const result = JSON.parse(stdout) as ExportResultMessage;
    expect(result).toMatchObject({ ok: false, job_id: 'unknown', error: 'invalid_job' });
  });
});

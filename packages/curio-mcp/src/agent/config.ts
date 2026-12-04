/**
 * Zod-validated configuration schema for the Curio multi-agent supervisor (`agents.json`).
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { credentialsDir } from '../credentials.js';

export const AGENT_RUNNERS = ['pi', 'claude', 'codex', 'opencode', 'acp'] as const;
export type AgentRunner = (typeof AGENT_RUNNERS)[number];

export const DEFAULT_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
export const DEFAULT_RECONCILE_MS = 60_000;

export const agentConfigSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Agent name is required.')
    .max(64, 'Agent name must be 64 characters or fewer.')
    .regex(/^[a-zA-Z0-9._-]+$/, 'Agent name may only contain letters, digits, ".", "_", and "-".'),
  runner: z.enum(AGENT_RUNNERS),
  bin: z.string().trim().min(1).optional(),
  cwd: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  system: z.string().max(8_000).optional(),
  catch_all: z.boolean().optional(),
  timeout_ms: z.number().int().min(50).max(3_600_000).optional(),
  max_output_bytes: z.number().int().min(256).max(10_485_760).optional(),
  extra_args: z.array(z.string()).optional(),
  allowed_authors: z.array(z.string().trim().min(1)).optional(),
  passthrough_env: z.array(z.string().trim().min(1)).optional(),
});

export type AgentEntryConfig = z.infer<typeof agentConfigSchema>;

export const agentsConfigSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url('url must be a valid http(s) URL.')
      .refine((value) => /^https?:\/\//.test(value), 'url must start with http:// or https://.')
      .optional(),
    poll_ms: z.number().int().min(1_000).max(600_000).optional(),
    keep_awake: z.boolean().optional(),
    state_dir: z.string().trim().min(1).optional(),
    agents: z.array(agentConfigSchema).min(1, 'At least one agent must be configured.'),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    let catchAllCount = 0;
    for (let index = 0; index < config.agents.length; index += 1) {
      const entry = config.agents[index]!;
      const lower = entry.name.toLowerCase();
      if (seen.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['agents', index, 'name'],
          message: `Duplicate agent name "${entry.name}". Each agent must have a unique handle.`,
        });
      }
      seen.add(lower);
      if (entry.catch_all === true) {
        catchAllCount += 1;
        if (catchAllCount > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['agents', index, 'catch_all'],
            message: 'At most one agent may have catch_all: true.',
          });
        }
      }
    }
  });

export type AgentsConfig = z.infer<typeof agentsConfigSchema>;

export function defaultAgentsConfigPath(): string {
  return path.join(credentialsDir(), 'agents.json');
}

export function parseAgentsConfig(raw: unknown): AgentsConfig {
  const parsed = agentsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
      .join('; ');
    throw new Error(`Invalid agents.json configuration: ${details}`);
  }
  return parsed.data;
}

export async function loadAgentsConfig(filePath?: string): Promise<{ path: string; config: AgentsConfig }> {
  const resolved = path.resolve(filePath ?? defaultAgentsConfigPath());
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(
        `Agent config not found at ${resolved}. Run \`curio-mcp agent init\` to create one.`,
      );
    }
    throw new Error(
      `Failed to read agent config at ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { path: resolved, config: parseAgentsConfig(raw) };
}

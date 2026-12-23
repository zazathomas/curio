import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../../../packages/shared/src/scopes.js';
import { toolSchemaFor } from '../../../apps/server/src/routes/mcp/registry.js';
import {
  ALWAYS_ON_AGENT_SYSTEM_PROMPT,
  buildAgentSystemPrompt,
  buildSafeCommentPrompt,
  buildSafeEditRequestPrompt,
} from '../src/agent/security.js';

const TOOL_NAME = /\bcurio_[a-z][a-z0-9_]*\b/g;

function toolNamesIn(text: string): string[] {
  return [...new Set(text.match(TOOL_NAME) ?? [])];
}

function commentAddArgNames(text: string): string[] {
  const names: string[] = [];
  const calls = /curio_comment_add\(([^)]*)\)/g;
  for (const match of text.matchAll(calls)) {
    const args = match[1] ?? '';
    for (const arg of args.matchAll(/(?:^|[,\s(])([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) {
      if (arg[1]) names.push(arg[1]);
    }
  }
  return [...new Set(names)];
}

const baseComment = {
  agentName: 'pi-docs',
  baseUrl: 'https://curio.example.com',
  ownerEmail: 'alice@example.com',
  artifact: { slug: 'doc', title: 'Doc', type: 'text/markdown', current_version: 2 },
  comment: { id: 'c-9', author_email: 'alice@example.com', author_via: 'web', body: 'please update' },
  thread: [],
};

describe('agent prompts reference real Curio tools and arguments', () => {
  it('builds every prompt variant with only shared tool names and valid curio_comment_add arguments', () => {
    const cardComment = {
      id: 'c-12',
      author_email: 'alice@example.com',
      author_via: 'web',
      body: 'work this card',
      anchor: { kind: 'board_card', cardId: 'card-7', cardTitle: 'Ship it' },
    };
    const variants: Record<string, string> = {
      system: buildAgentSystemPrompt('Be terse.'),
      firstTurn: buildSafeCommentPrompt(baseComment),
      resumedTurn: buildSafeCommentPrompt({ ...baseComment, resumedSession: true }),
      boardCard: buildSafeCommentPrompt({
        ...baseComment,
        comment: cardComment,
        thread: [],
        cardSummary: '{"id":"card-7","title":"Ship it","column_id":"todo"}',
      }),
      boardCardResumed: buildSafeCommentPrompt({
        ...baseComment,
        comment: cardComment,
        thread: [],
        resumedSession: true,
        cardSummary: '{"id":"card-7","title":"Ship it","column_id":"todo"}',
      }),
      editRequest: buildSafeEditRequestPrompt({
        agentName: 'pi-docs',
        baseUrl: 'https://curio.example.com',
        ownerEmail: 'alice@example.com',
        artifact: baseComment.artifact,
        req: { id: 'req-1', excerpt: 'hello', instruction: 'update it', author_email: 'alice@example.com' },
      }),
    };
    expect(ALWAYS_ON_AGENT_SYSTEM_PROMPT).toBeTruthy();

    const schema = toolSchemaFor('curio_comment_add').inputSchema;
    const properties = schema.properties as Record<string, unknown>;
    const required = schema.required as string[];
    expect(Array.isArray(required)).toBe(true);

    for (const [name, prompt] of Object.entries(variants)) {
      const names = toolNamesIn(prompt);
      expect(names.length, `${name} should mention at least one curio tool`).toBeGreaterThan(0);
      for (const tool of names) {
        expect(ALL_TOOLS, `${name} mentions unknown tool ${tool}`).toContain(tool);
      }
      if (name === 'system' || name.startsWith('first') || name.startsWith('resumed') || name.startsWith('board')) {
        const args = commentAddArgNames(prompt);
        expect(args.length, `${name} should show curio_comment_add arguments`).toBeGreaterThan(0);
        for (const arg of args) {
          expect(Object.keys(properties), `${name} uses unknown curio_comment_add argument ${arg}`).toContain(arg);
        }
        for (const key of required) {
          expect(args, `${name} is missing required curio_comment_add argument ${key}`).toContain(key);
        }
      }
    }
  });

  it('only names real shared tools in docs/always-on-agents.md', async () => {
    const docPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../docs/always-on-agents.md');
    const doc = await readFile(docPath, 'utf8');
    const names = toolNamesIn(doc);
    expect(names.length).toBeGreaterThan(0);
    for (const tool of names) {
      expect(ALL_TOOLS, `docs mention unknown tool ${tool}`).toContain(tool);
    }
  });
});

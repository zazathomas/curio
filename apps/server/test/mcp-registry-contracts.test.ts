/**
 * Permanent contract tests for the split MCP modules.
 *
 * The registry is the single source for discovery, required scopes, annotations and argument
 * coverage; the session table and `curio_get` contract are exercised directly so a future
 * refactor cannot silently drift discovery from runtime behavior.
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ALL_SCOPES,
  ALL_TOOLS,
  SCOPE,
  SUPPORTED_MIME_TYPES,
  TOOL_ANNOTATIONS,
  TOOL_SCOPES,
  hasScope,
  type Scope,
} from '@curio/shared';
import type { Actor } from '../src/context.js';
import type { McpDeps, McpToolResult, ToolContext } from '../src/routes/mcp/contracts.js';
import {
  IMPLEMENTED_TOOLS,
  MCP_INSTRUCTIONS,
  VENDORED_LIBRARIES,
  MCP_TOOL_ANNOTATIONS,
  MCP_TOOL_SCOPES,
  TOOL_SCHEMAS,
  TOOL_SLUG_ARGS,
  artifactScopeFailure,
  assertSlugArgsCovered,
  toolDescriptorsFor,
  toolSchemaFor,
  visibleToolNames,
} from '../src/routes/mcp/registry.js';
import { callTool, TOOL_HANDLERS, assertHandlersCovered } from '../src/routes/mcp/tools/index.js';
import { VENDORED_SPECIFIERS } from '../src/services/transpile.js';
import {
  CURIO_GET_DEFAULTS,
  CURIO_GET_DISCOVERY_SCHEMA,
  CURIO_GET_LEGACY_ALIASES,
  curioGetRuntimeSchema,
  parseCurioGetArguments,
} from '../src/routes/mcp/tools/curioGet.js';
import { failure } from '../src/routes/mcp/results.js';
import {
  SESSION_TTL_MS,
  SessionRegistry,
  sameMcpCredential,
  type SessionEntry,
} from '../src/routes/mcp/sessions.js';

function makeActor(overrides: Partial<Actor> = {}): Actor {
  return {
    kind: 'agent',
    userId: 'user-1',
    email: 'agent@example.com',
    user: null,
    scopes: [...ALL_SCOPES],
    artifactScope: null,
    tokenId: 'token-1',
    tokenName: 'contract-test',
    oauthClientId: null,
    sessionId: null,
    clientSessionId: null,
    clientName: 'contract-test',
    via: 'agent',
    authSource: 'token',
    groups: [],
    ip: null,
    userAgent: null,
    ...overrides,
  };
}

function context(actor = makeActor()): ToolContext {
  return {
    deps: {} as McpDeps,
    actor,
    clientName: actor.clientName,
    appHost: false,
    requestId: 1,
  };
}

function errorPayload(result: McpToolResult): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

describe('MCP registry contracts', () => {
  it('registers exactly the advertised tools with a schema, scope, annotations and handler', () => {
    expect([...IMPLEMENTED_TOOLS].sort()).toEqual([...ALL_TOOLS].sort());
    expect(Object.keys(TOOL_SCHEMAS).sort()).toEqual([...IMPLEMENTED_TOOLS].sort());
    expect(Object.keys(TOOL_HANDLERS).sort()).toEqual([...IMPLEMENTED_TOOLS].sort());
    for (const tool of IMPLEMENTED_TOOLS) {
      expect(MCP_TOOL_SCOPES[tool]).toBe(TOOL_SCOPES[tool]);
      expect(MCP_TOOL_ANNOTATIONS[tool]).toBe(TOOL_ANNOTATIONS[tool]);
      const schema = toolSchemaFor(tool);
      expect(schema.description.length, tool).toBeGreaterThan(20);
      expect(schema.inputSchema.type, tool).toBe('object');
      expect(typeof TOOL_HANDLERS[tool], tool).toBe('function');
    }
    expect(() => assertSlugArgsCovered()).not.toThrow();
    expect(() => assertHandlersCovered()).not.toThrow();
  });

  it('compiles every advertised input schema as JSON Schema', () => {
    const validator = new AjvJsonSchemaValidator();
    for (const tool of IMPLEMENTED_TOOLS) {
      const schema = toolSchemaFor(tool);
      const validate = validator.getValidator({
        ...schema.inputSchema,
        additionalProperties: false,
      } as never);
      const properties = (schema.inputSchema.properties ?? {}) as Record<string, unknown>;
      const args: Record<string, unknown> = {};
      for (const required of (schema.inputSchema.required ?? []) as string[]) {
        if (required === 'artifact') args[required] = 'quiet-harbor-4f2a';
      }
      // A required-only payload either validates or fails on the missing business fields,
      // but compilation itself must never throw. Optional properties stay advertised.
      expect(properties, tool).toBeTypeOf('object');
      expect(() => validate(args), tool).not.toThrow();
    }
  });

  it('filters discovery by scope for every possible scope set', () => {
    for (let mask = 0; mask < 1 << ALL_SCOPES.length; mask += 1) {
      const granted = ALL_SCOPES.filter((_, index) => (mask & (1 << index)) !== 0);
      const expected = ALL_TOOLS.filter((tool) => hasScope(granted, TOOL_SCOPES[tool])).sort();
      expect(visibleToolNames({ scopes: granted }).sort(), `mask ${mask}`).toEqual(expected);
      expect(
        toolDescriptorsFor({ scopes: granted }, false).map((tool) => tool.name).sort(),
        `mask ${mask}`,
      ).toEqual(expected);
    }
  });

  it('adds _meta.ui only to curio_get and only for a negotiated Apps host', () => {
    const readOnly = { scopes: [SCOPE.READ] as Scope[] };
    const plain = toolDescriptorsFor(readOnly, false);
    expect(plain.every((tool) => tool._meta === undefined)).toBe(true);

    const apps = toolDescriptorsFor(readOnly, true);
    const decorated = apps.filter((tool) => tool._meta !== undefined);
    expect(decorated.map((tool) => tool.name)).toEqual(['curio_get']);
    expect(decorated[0]?._meta?.ui.visibility).toEqual(['model', 'app']);
    // The legacy descriptor fields are byte-identical between hosts.
    const plainGet = plain.find((tool) => tool.name === 'curio_get');
    expect(decorated[0]?.description).toBe(plainGet?.description);
    expect(decorated[0]?.inputSchema).toEqual(plainGet?.inputSchema);
    expect(MCP_INSTRUCTIONS).toContain('curio_get');
  });

  it('enforces artifact scope through every slug-bearing argument', () => {
    const artifactScoped = makeActor({ artifactScope: ['allowed'] });
    expect(artifactScopeFailure(artifactScoped, 'curio_get', { artifact: 'allowed' })).toBeNull();
    expect(artifactScopeFailure(artifactScoped, 'curio_get', { artifact: 'curio://allowed/v/2' })).toBeNull();
    expect(
      artifactScopeFailure(artifactScoped, 'curio_get', { artifact: 'http://localhost:3000/a/allowed' }),
    ).toBeNull();

    for (const [tool, args] of Object.entries(TOOL_SLUG_ARGS) as [string, readonly string[]][]) {
      const blocked = artifactScopeFailure(
        artifactScoped,
        tool as keyof typeof TOOL_SLUG_ARGS,
        Object.fromEntries(args.map((name) => [name, 'other'])),
      );
      expect(blocked, tool).not.toBeNull();
      expect(errorPayload(blocked!)).toMatchObject({ error: 'artifact_scope_violation', allowed: ['allowed'] });
    }

    const mint = artifactScopeFailure(artifactScoped, 'curio_create', { title: 'x', type: 'text/plain' });
    expect(errorPayload(mint!)).toMatchObject({ error: 'artifact_scope_violation' });
    expect(artifactScopeFailure(artifactScoped, 'curio_whoami', {})).toBeNull();
    expect(artifactScopeFailure(makeActor(), 'curio_get', { artifact: 'anything' })).toBeNull();
    expect(
      artifactScopeFailure(artifactScoped, 'curio_inspect', {
        source: { kind: 'artifact', artifact: 'allowed' },
      }),
    ).toBeNull();
    expect(
      errorPayload(
        artifactScopeFailure(artifactScoped, 'curio_inspect', {
          source: { kind: 'artifact', artifact: 'other' },
        })!,
      ),
    ).toMatchObject({ error: 'artifact_scope_violation' });
    expect(
      errorPayload(
        artifactScopeFailure(artifactScoped, 'curio_inspect', {
          source: { kind: 'draft', type: 'text/plain', content: 'x' },
        })!,
      ),
    ).toMatchObject({ error: 'artifact_scope_violation' });
  });

  it('hides curio_inspect in discovery while the deployment leaves inspection disabled', () => {
    const full = makeActor();
    expect(visibleToolNames(full, { inspectionEnabled: true })).toContain('curio_inspect');
    expect(visibleToolNames(full, { inspectionEnabled: false })).not.toContain('curio_inspect');
    expect(
      toolDescriptorsFor(full, false, { inspectionEnabled: false }).map((tool) => tool.name),
    ).not.toContain('curio_inspect');
  });

  it('rejects unknown tools and missing scopes with the documented error shape', async () => {
    const unknown = await callTool(context(), 'curio_not_a_tool', {});
    expect(unknown.isError).toBe(true);
    expect(errorPayload(unknown)).toMatchObject({ error: 'unknown_tool' });

    for (const tool of IMPLEMENTED_TOOLS) {
      const required = MCP_TOOL_SCOPES[tool];
      // `null` marks a scope-free tool: any authenticated credential may call it.
      if (required === null) continue;
      const withoutScope = makeActor({ scopes: ALL_SCOPES.filter((scope) => scope !== required) });
      const result = await callTool(context(withoutScope), tool, {});
      expect(result.isError, tool).toBe(true);
      expect(errorPayload(result), tool).toMatchObject({
        error: 'missing_scope',
        required_scope: required,
        tool,
      });
    }
  });

  it('keeps curio_whoami callable by a credential with any single scope', async () => {
    expect(MCP_TOOL_SCOPES.curio_whoami).toBeNull();
    for (const scope of ALL_SCOPES) {
      const actor = makeActor({ scopes: [scope] });
      expect(visibleToolNames(actor), scope).toContain('curio_whoami');
      expect(
        toolDescriptorsFor(actor, false).map((tool) => tool.name),
        scope,
      ).toContain('curio_whoami');
    }
    const shareOnly = makeActor({ scopes: [SCOPE.SHARE] });
    expect(visibleToolNames(shareOnly)).not.toContain('curio_get');
    expect(visibleToolNames(shareOnly)).not.toContain('curio_create');
  });

  it('advertises every supported artifact type with a short hint under the description budget', () => {
    const properties = toolSchemaFor('curio_create').inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    const description = properties.type?.description ?? '';
    for (const type of SUPPORTED_MIME_TYPES) {
      expect(description, type).toContain(type);
    }
    expect(description).toContain('application/vnd.curio.react (transpiled server-side)');
    expect(description.length).toBeLessThan(700);
  });

  it('advertises only vendored libraries the sandbox can actually resolve', () => {
    // Actionable 422s quote `VENDORED_SPECIFIERS`, so discovery must not list anything the
    // transpiler would reject.
    for (const library of VENDORED_LIBRARIES) {
      if (library === 'tailwindcss (runtime)') continue;
      expect(
        VENDORED_SPECIFIERS.some((specifier) => library === specifier || library.startsWith(`${specifier}/`)),
        library,
      ).toBe(true);
    }
    for (const added of ['@curio/ui', '@tanstack/react-table', '@xyflow/react', 'marked', 'dompurify', 'motion/react']) {
      expect(VENDORED_LIBRARIES as readonly string[]).toContain(added);
      expect(toolSchemaFor('curio_create').description).toContain(added);
      expect(MCP_INSTRUCTIONS).toContain(added);
    }
    expect(toolSchemaFor('curio_storage_write').inputSchema.properties).toMatchObject({
      value: { description: expect.stringContaining('256 KiB') },
    });
  });
});

describe('curio_get discovery/runtime contract', () => {
  it('advertises exactly the canonical runtime options', () => {
    const discovery = CURIO_GET_DISCOVERY_SCHEMA.inputSchema as unknown as {
      required: string[];
      properties: Record<string, Record<string, unknown>>;
    };
    const properties = Object.keys(discovery.properties);
    const runtimeProperties = Object.keys(curioGetRuntimeSchema.shape);
    for (const name of properties) expect(runtimeProperties, name).toContain(name);
    for (const alias of Object.keys(CURIO_GET_LEGACY_ALIASES)) {
      expect(properties, `${alias} must stay unadvertised`).not.toContain(alias);
      expect(runtimeProperties, `${alias} must stay accepted`).toContain(alias);
    }
    expect([...discovery.required]).toEqual(['artifact']);
  });

  it('keeps discovery types and constraints aligned with the runtime validators', () => {
    const discovery = CURIO_GET_DISCOVERY_SCHEMA.inputSchema as unknown as {
      properties: Record<string, Record<string, unknown>>;
    };
    const zodKind = (schema: z.ZodTypeAny): string => {
      let current: unknown = schema;
      while (current instanceof z.ZodOptional || current instanceof z.ZodNullable) current = current.unwrap();
      if (current instanceof z.ZodString) return 'string';
      if (current instanceof z.ZodNumber) return 'number';
      if (current instanceof z.ZodBoolean) return 'boolean';
      return 'unknown';
    };
    for (const [name, property] of Object.entries(discovery.properties)) {
      const runtime = curioGetRuntimeSchema.shape[name as keyof typeof curioGetRuntimeSchema.shape];
      expect(runtime, name).toBeDefined();
      const advertised = property.type === 'integer' ? 'number' : property.type;
      expect(advertised, name).toBe(zodKind(runtime));
    }
    // Positive version and nonempty cursor are part of the runtime contract, so discovery
    // must advertise the same lower bound.
    expect(discovery.properties.version).toMatchObject({ type: 'integer', minimum: 1 });
    expect(discovery.properties.cursor).toMatchObject({ type: 'string', minLength: 1 });
    expect(() => parseCurioGetArguments({ artifact: 'slug', version: 0 })).toThrow();
    expect(() => parseCurioGetArguments({ artifact: 'slug', version: 1.5 })).toThrow();
    expect(() => parseCurioGetArguments({ artifact: 'slug', cursor: '' })).toThrow();
  });

  it('keeps the advertised defaults identical to runtime normalization', () => {
    const properties = CURIO_GET_DISCOVERY_SCHEMA.inputSchema.properties as unknown as Record<
      string,
      { default?: unknown }
    >;
    expect(properties.preview_only?.default).toBe(CURIO_GET_DEFAULTS.preview_only);
    expect(properties.include_content?.default).toBe(CURIO_GET_DEFAULTS.include_content);
    expect(properties.include_comments?.default).toBe(CURIO_GET_DEFAULTS.include_comments);
    expect(properties.include_pending?.default).toBe(CURIO_GET_DEFAULTS.include_pending);
    expect(properties.include_checks?.default).toBe(CURIO_GET_DEFAULTS.include_checks);
    expect(properties.include_inspection?.default).toBe(CURIO_GET_DEFAULTS.include_inspection);
    expect(properties.manifest?.default).toBe(CURIO_GET_DEFAULTS.manifest);

    const normalized = parseCurioGetArguments({ artifact: 'quiet-harbor-4f2a' });
    expect(normalized).toEqual({
      artifact: 'quiet-harbor-4f2a',
      version: undefined,
      previewOnly: false,
      includeContent: true,
      includeContentProvided: false,
      includeComments: false,
      includePending: false,
      includeChecks: false,
      includeInspection: false,
      manifest: false,
      file: undefined,
      lineStart: undefined,
      lineEnd: undefined,
      search: undefined,
      ifSha256: undefined,
      cursor: undefined,
    });
  });

  it('folds legacy aliases onto the canonical options', () => {
    const sha = 'a'.repeat(64);
    const legacy = parseCurioGetArguments({
      artifact: 'slug',
      include_manifest: true,
      start_line: 2,
      end_line: 9,
      query: 'needle',
      sha256: sha,
      manifest: false,
      line_start: 1,
      line_end: 3,
      search: 'canonical wins',
      if_sha256: sha,
    });
    expect(legacy).toMatchObject({
      manifest: true,
      lineStart: 1,
      lineEnd: 3,
      search: 'canonical wins',
      ifSha256: sha,
    });
  });

  it('reports validation errors with the canonical argument path', () => {
    for (const args of [
      { artifact: 'slug', if_sha256: 'not-a-hash' },
      { artifact: 'slug', search: 'x'.repeat(10_000) },
      { artifact: 'slug', line_start: 0 },
      { artifact: 'slug', cursor: 'x'.repeat(10_000) },
      {},
    ]) {
      let parsed: unknown;
      try {
        parsed = parseCurioGetArguments(args);
      } catch (error) {
        parsed = error;
      }
      expect(parsed).toBeInstanceOf(Error);
      const result = failure(parsed);
      const payload = errorPayload(result);
      expect(result.isError).toBe(true);
      expect(payload.error).toBe('validation_error');
      expect(String(payload.message).length).toBeGreaterThan(0);
      expect(Array.isArray(payload.issues) ? payload.issues.length : 0).toBeGreaterThan(0);
    }
  });
});

describe('MCP session contracts', () => {
  it('keeps static tokens pinned and follows OAuth access-token rotation', () => {
    const base = makeActor();
    expect(sameMcpCredential(base, makeActor())).toBe(true);
    expect(sameMcpCredential(base, makeActor({ tokenId: 'token-2' }))).toBe(false);
    expect(sameMcpCredential(base, makeActor({ authSource: 'plugin' }))).toBe(false);
    expect(sameMcpCredential(base, makeActor({ scopes: [SCOPE.READ] }))).toBe(false);
    expect(sameMcpCredential(base, makeActor({ artifactScope: ['a'] }))).toBe(false);

    const oauth = makeActor({ tokenId: 'access-1', oauthClientId: 'client-1' });
    const rotated = makeActor({ tokenId: 'access-2', oauthClientId: 'client-1' });
    expect(sameMcpCredential(oauth, rotated)).toBe(true);
    expect(sameMcpCredential(oauth, makeActor({ tokenId: 'access-3', oauthClientId: 'client-2' }))).toBe(false);
    // Same scopes in a different order still identify the same credential.
    const reordered = makeActor({ scopes: [...ALL_SCOPES].reverse() });
    expect(sameMcpCredential(base, reordered)).toBe(true);
    expect(sameMcpCredential(makeActor({ artifactScope: ['a', 'b'] }), makeActor({ artifactScope: ['b', 'a'] }))).toBe(
      true,
    );
  });

  function entry(actor: Actor): { entry: SessionEntry; closed: () => boolean } {
    let disposed = false;
    let transportClosed = false;
    return {
      entry: {
        server: {} as Server,
        transport: {
          close: async () => {
            transportClosed = true;
          },
        } as unknown as SessionEntry['transport'],
        actor,
        lastSeen: Date.now(),
        dispose: () => {
          disposed = true;
        },
      },
      closed: () => disposed && transportClosed,
    };
  }

  it('closes, sweeps and revokes sessions idempotently', () => {
    const registry = new SessionRegistry();
    const first = entry(makeActor({ tokenId: 't1' }));
    const second = entry(makeActor({ tokenId: 't2' }));
    const anonymousToken = entry(makeActor({ tokenId: null }));
    const otherUser = entry(makeActor({ userId: 'user-2', tokenId: 't1' }));
    registry.register('s1', first.entry);
    registry.register('s2', second.entry);
    registry.register('s3', anonymousToken.entry);
    registry.register('s4', otherUser.entry);
    expect(registry.size).toBe(4);

    registry.revokeToken('user-1', 't1');
    expect(registry.get('s1')).toBeUndefined();
    expect(first.closed()).toBe(true);
    expect(registry.get('s2')).toBeDefined();
    // A null token id session (anonymous/plugin) is never matched by a token revocation.
    expect(registry.get('s3')).toBeDefined();
    expect(registry.get('s4')).toBeDefined();

    registry.close('s1');
    expect(registry.size).toBe(3);

    second.entry.lastSeen = Date.now() - SESSION_TTL_MS - 1;
    registry.sweep();
    expect(registry.get('s2')).toBeUndefined();
    expect(second.closed()).toBe(true);
    expect(registry.size).toBe(2);
    registry.close('s2');
    expect(registry.size).toBe(2);
    // Revoking every token for a user leaves token-less (plugin/anonymous) sessions and
    // other users' sessions alone.
    registry.revokeToken('user-1', null);
    expect(registry.get('s3')).toBeDefined();
    expect(registry.get('s4')).toBeDefined();
    registry.revokeToken('user-2', 't1');
    expect(registry.get('s4')).toBeUndefined();
    expect(otherUser.closed()).toBe(true);
    expect(registry.get('s3')).toBeDefined();
    expect(anonymousToken.closed()).toBe(false);
  });
});

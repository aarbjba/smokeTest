#!/usr/bin/env node
/**
 * Composer MCP server.
 *
 * Maintains a single in-memory SwarmConfig tree being authored across the
 * stdio session. Each tool returns the updated preview so the calling agent
 * (and the frontend listening to the MCP stream) can render it live.
 *
 * The tree is addressed by `path`: an array of sub-swarm coordinator IDs
 * walking from the root. `[]` means the root swarm; `['review']` means the
 * sub-swarm hanging off the coordinator with id `review` at the root.
 * Walking is hidden behind `resolveSwarm()` so callers never touch the
 * tree shape directly — the only public contract is a typed path.
 *
 * Configuration (env):
 *   WERKBANK_API_URL  — werkbank API base URL (default http://localhost:3001)
 *   CONFIG_NAME       — optional default name for save_as_preset / run_tree(save)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API_URL     = (process.env.WERKBANK_API_URL ?? 'http://localhost:3001').replace(/\/$/, '');
const CONFIG_NAME = process.env.CONFIG_NAME ?? '';

// ─── apiCall ────────────────────────────────────────────────────────────────
//
// Copied verbatim from architect-server.ts on purpose: factoring it into a
// shared module would require a new file in src/ and complicate the bin
// surface for two small servers. Keep the helper local until a third server
// needs it; then promote.
async function apiCall<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    let msg = resp.statusText;
    try { msg = JSON.parse(body).error ?? msg; } catch { /* ignore */ }
    const err = new Error(`werkbank API ${resp.status}: ${msg}`) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  if (resp.status === 204) return undefined as T;
  return (await resp.json()) as T;
}

// ─── Tree state (single in-memory root) ─────────────────────────────────────
//
// We deliberately avoid importing SwarmConfig types from apps/api: the MCP
// server should stay decoupled from API internals and validates against the
// live `/api/swarm/validate` endpoint. The shapes below are the minimum we
// need to navigate the tree.

type Topology = string;

interface Coordinator {
  kind: 'agent' | 'subSwarm';
  id: string;
  // agent-only:
  role?: string;
  model?: 'haiku' | 'sonnet' | 'opus';
  systemPromptTemplate?: string;
  // subSwarm-only:
  failureMode?: 'continue' | 'abort';
  config?: SwarmConfig;
  // pass-through extras preserved by mutations:
  [key: string]: unknown;
}

interface SwarmConfig {
  topology: Topology;
  goal: string;
  coordinators: Coordinator[];
  topologyOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

let currentTree: SwarmConfig | null = null;

/**
 * Walk `path` from the root and return the SwarmConfig at that location.
 * Each path segment must resolve to a sub-swarm coordinator's nested config;
 * agent leaves are not navigable. Throws with a descriptive error on any
 * missing segment so callers see exactly which id failed.
 */
function resolveSwarm(path: readonly string[]): SwarmConfig {
  if (!currentTree) throw new Error('tree is empty — call init_root first');
  let cur: SwarmConfig = currentTree;
  for (let i = 0; i < path.length; i++) {
    const id = path[i];
    const coord = cur.coordinators.find(c => c.id === id);
    if (!coord) {
      throw new Error(`path segment [${i}]="${id}" not found at depth ${i}`);
    }
    if (coord.kind !== 'subSwarm' || !coord.config) {
      throw new Error(`path segment [${i}]="${id}" is not a sub-swarm coordinator`);
    }
    cur = coord.config;
  }
  return cur;
}

/** Find an agent coordinator at `path` by its id, or throw. */
function resolveAgent(path: readonly string[], coordId: string): Coordinator {
  const swarm = resolveSwarm(path);
  const coord = swarm.coordinators.find(c => c.id === coordId);
  if (!coord) throw new Error(`coordinator "${coordId}" not found at path [${path.join(',')}]`);
  if (coord.kind !== 'agent') throw new Error(`coordinator "${coordId}" is a sub-swarm, not an agent`);
  return coord;
}

/** Wrap a successful tool result with the current preview. */
function ok(extra: Record<string, unknown> = {}) {
  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({ ok: true, ...extra, preview: currentTree }),
    }],
  };
}

/** Wrap a thrown error from any tool body. */
function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{
      type: 'text' as const,
      text: JSON.stringify({ ok: false, error: message }),
    }],
  };
}

// ─── Schema fragments shared by several tools ───────────────────────────────

const TopologyEnum = z.enum([
  'concurrent', 'debate-with-judge', 'mixture-of-agents', 'majority-voting',
  'sequential', 'hierarchical', 'planner-worker', 'round-robin', 'council-as-judge',
  'groupchat', 'heavy-swarm', 'agent-rearrange', 'graph-workflow',
]);
const ModelEnum    = z.enum(['haiku', 'sonnet', 'opus']);
const FailureMode  = z.enum(['continue', 'abort']);
const PathSchema   = z.array(z.string()).default([]);

const server = new McpServer({ name: 'composer-mcp', version: '0.1.0' });

// ─── init_root ───────────────────────────────────────────────────────────────
server.tool(
  'init_root',
  'Reset the in-memory tree and start a new root swarm with the given topology and goal. Subsequent tools mutate this tree until init_root is called again.',
  {
    topology: TopologyEnum,
    goal:     z.string().min(1),
  },
  async ({ topology, goal }) => {
    try {
      currentTree = { topology, goal, coordinators: [] };
      return ok({ reset: true });
    } catch (err) { return fail(err); }
  },
);

// ─── add_node ────────────────────────────────────────────────────────────────
server.tool(
  'add_node',
  'Append a coordinator to the swarm at parent_path. type="agent" creates a leaf; type="subSwarm" creates a nested swarm whose topology defaults to "sequential" and which can be edited further by passing its id in subsequent paths.',
  {
    parent_path: PathSchema,
    type:        z.enum(['agent', 'subSwarm']),
    id:          z.string().min(1),
    role:        z.string().optional(),
    prompt:      z.string().optional(),
    model:       ModelEnum.optional(),
    topology:    TopologyEnum.optional(),
    failureMode: FailureMode.optional(),
  },
  async ({ parent_path, type, id, role, prompt, model, topology, failureMode }) => {
    try {
      const parent = resolveSwarm(parent_path);
      if (parent.coordinators.some(c => c.id === id)) {
        throw new Error(`coordinator id "${id}" already exists at path [${parent_path.join(',')}]`);
      }
      let coord: Coordinator;
      if (type === 'agent') {
        coord = {
          kind:                 'agent',
          id,
          role:                 role  ?? '',
          model:                model ?? 'sonnet',
          systemPromptTemplate: prompt ?? '',
        };
      } else {
        coord = {
          kind:        'subSwarm',
          id,
          failureMode: failureMode ?? 'continue',
          config: {
            topology: topology ?? 'sequential',
            goal:     parent.goal,
            coordinators: [],
          },
        };
      }
      parent.coordinators.push(coord);
      return ok({ added: { path: parent_path, id, type } });
    } catch (err) { return fail(err); }
  },
);

// ─── set_topology ────────────────────────────────────────────────────────────
server.tool(
  'set_topology',
  'Change the topology of the swarm at path. The coordinators array is preserved — caller is responsible for ensuring the existing roles fit the new topology (use validate_tree afterwards).',
  {
    path:     PathSchema,
    topology: TopologyEnum,
  },
  async ({ path, topology }) => {
    try {
      const swarm = resolveSwarm(path);
      swarm.topology = topology;
      return ok({ updated: { path, topology } });
    } catch (err) { return fail(err); }
  },
);

// ─── set_option ──────────────────────────────────────────────────────────────
server.tool(
  'set_option',
  'Set a single key on topologyOptions of the swarm at path (e.g. {key:"debateRounds", value:5}). Creates topologyOptions if absent. Values are stored as-is and validated by validate_tree.',
  {
    path:  PathSchema,
    key:   z.string().min(1),
    value: z.unknown(),
  },
  async ({ path, key, value }) => {
    try {
      const swarm = resolveSwarm(path);
      const opts = (swarm.topologyOptions ?? {}) as Record<string, unknown>;
      opts[key] = value;
      swarm.topologyOptions = opts;
      return ok({ updated: { path, key } });
    } catch (err) { return fail(err); }
  },
);

// ─── set_prompt ──────────────────────────────────────────────────────────────
server.tool(
  'set_prompt',
  'Replace the systemPromptTemplate of an agent coordinator at path. Use this to refine a single agent without rebuilding the tree.',
  {
    path:     PathSchema,
    coord_id: z.string().min(1),
    prompt:   z.string().min(1),
  },
  async ({ path, coord_id, prompt }) => {
    try {
      const agent = resolveAgent(path, coord_id);
      agent.systemPromptTemplate = prompt;
      return ok({ updated: { path, coord_id } });
    } catch (err) { return fail(err); }
  },
);

// ─── replace_subtree ─────────────────────────────────────────────────────────
server.tool(
  'replace_subtree',
  'Overwrite the swarm at path with the supplied SwarmConfig. Path=[] replaces the entire root tree (init_root + bulk fill in one call). Useful after use_preset or when the agent has assembled a complete config externally.',
  {
    path:   PathSchema,
    config: z.record(z.unknown()),
  },
  async ({ path, config }) => {
    try {
      const incoming = config as unknown as SwarmConfig;
      if (path.length === 0) {
        currentTree = JSON.parse(JSON.stringify(incoming));
        return ok({ replaced: 'root' });
      }
      // Replace inside the parent: walk to parent, swap the child's `config`.
      const parentPath = path.slice(0, -1);
      const lastId     = path[path.length - 1];
      const parent     = resolveSwarm(parentPath);
      const target     = parent.coordinators.find(c => c.id === lastId);
      if (!target || target.kind !== 'subSwarm') {
        throw new Error(`path tail "${lastId}" is not a sub-swarm coordinator`);
      }
      target.config = JSON.parse(JSON.stringify(incoming));
      return ok({ replaced: path });
    } catch (err) { return fail(err); }
  },
);

// ─── validate_tree ───────────────────────────────────────────────────────────
server.tool(
  'validate_tree',
  'Validate the current tree via the werkbank API (Zod schema + topology handler validate()). Returns the normalized config on success or structured errors. Call before run_tree.',
  {},
  async () => {
    try {
      if (!currentTree) throw new Error('tree is empty — call init_root first');
      const result = await apiCall<Record<string, unknown>>('/api/swarm/validate', {
        method: 'POST',
        body:   JSON.stringify({ config: currentTree }),
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ...result, preview: currentTree }) }],
      };
    } catch (err) { return fail(err); }
  },
);

// ─── propose_tree ────────────────────────────────────────────────────────────
//
// Echo-only: the frontend watches the MCP stream-json output for
// "propose_tree" tool calls and renders the preview live. No state change.
server.tool(
  'propose_tree',
  'Emit the current tree as a live preview for the frontend (no state change). Call this after a sequence of mutations whenever you want the UI to refresh.',
  {},
  async () => {
    try {
      return ok({ proposed: true });
    } catch (err) { return fail(err); }
  },
);

// ─── run_tree ────────────────────────────────────────────────────────────────
server.tool(
  'run_tree',
  'Start the current tree as a swarm run (non-blocking). Optionally also persist it as a saved config (save=true). Returns the runId and, if saved, the config_id.',
  {
    save: z.boolean().default(false),
    name: z.string().optional(),
  },
  async ({ save, name }) => {
    try {
      if (!currentTree) throw new Error('tree is empty — call init_root first');
      let savedConfigId: number | null = null;
      if (save) {
        const saved = await apiCall<{ id: number }>('/api/swarm/configs', {
          method: 'POST',
          body:   JSON.stringify({ name: name ?? CONFIG_NAME ?? '', config: currentTree }),
        });
        savedConfigId = saved.id;
      }
      const result = await apiCall<{ runId: string; status: string; urls?: Record<string, string> }>(
        '/api/swarm/run-async',
        { method: 'POST', body: JSON.stringify({ config: currentTree }) },
      );
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            ok:              true,
            run_id:          result.runId,
            status:          result.status,
            saved_config_id: savedConfigId,
            urls:            result.urls,
            preview:         currentTree,
          }),
        }],
      };
    } catch (err) { return fail(err); }
  },
);

// ─── list_presets ────────────────────────────────────────────────────────────
//
// The /api/swarm/presets route is being built in parallel (T4.2). If it is
// not yet mounted the API returns 404; we degrade gracefully so the agent
// can keep composing without aborting the session.
server.tool(
  'list_presets',
  'List available swarm presets (built-ins + user-saved). Optionally filter by category. If the preset endpoint is not yet available the call returns an empty list with a note.',
  {
    category: z.string().optional(),
  },
  async ({ category }) => {
    try {
      const qs = category ? `?category=${encodeURIComponent(category)}` : '';
      const result = await apiCall<{ presets: Array<Record<string, unknown>> }>(
        `/api/swarm/presets${qs}`,
      );
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ ok: true, count: result.presets.length, presets: result.presets }),
        }],
      };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) {
        return {
          content: [{
            type: 'text' as const,
            text: JSON.stringify({
              ok:      true,
              count:   0,
              presets: [],
              note:    'preset endpoint not yet available (route /api/swarm/presets returned 404)',
            }),
          }],
        };
      }
      return fail(err);
    }
  },
);

// ─── use_preset ──────────────────────────────────────────────────────────────
server.tool(
  'use_preset',
  'Load a preset by id and replace the current root tree with its config. Equivalent to fetching the preset and calling replace_subtree with path=[].',
  {
    id: z.string().min(1),
  },
  async ({ id }) => {
    try {
      const result = await apiCall<{ preset: { config: SwarmConfig } }>(
        `/api/swarm/presets/${encodeURIComponent(id)}`,
      );
      if (!result.preset?.config) throw new Error('preset has no config payload');
      currentTree = JSON.parse(JSON.stringify(result.preset.config));
      return ok({ loaded_preset: id });
    } catch (err) { return fail(err); }
  },
);

// ─── Start ───────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[composer-mcp] ready api=${API_URL}`);

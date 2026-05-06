/**
 * Pinia store for the Swarm Composer.
 *
 * Holds the current SwarmConfig tree being authored, validation state,
 * SSE-streamed run events, and undo/redo via snapshot ring buffer.
 *
 * Path navigation: `selectedPath: string[]` is a list of subSwarm-coord
 * IDs from root to the currently focused subtree. An empty path = root.
 */
import { defineStore } from 'pinia';
import { ref, computed, toRaw } from 'vue';
import {
  type SwarmConfig,
  type CoordinatorConfig,
  type AgentCoordinatorConfig,
  type SubSwarmCoordinatorConfig,
  type SwarmTopology,
  type SwarmEvent,
  type ValidationResult,
  DEFAULT_TOOL_PERMISSIONS,
} from '../types/swarm-composer';
import { swarmComposerApi } from '../api-composer';

const MAX_RUN_EVENTS = 1000;
const MAX_UNDO_DEPTH = 10;

function deepClone<T>(v: T): T {
  // null/undefined pass through — JSON.stringify(undefined) returns undefined (not a
  // string), so JSON.parse would throw. structuredClone handles them fine but can't
  // clone Vue Proxy objects. Solution: strip the Proxy with toRaw first, then JSON
  // round-trip. Guard null/undefined explicitly.
  if (v == null) return v;
  const raw = toRaw(v) as T;
  return JSON.parse(JSON.stringify(raw)) as T;
}

function emptyAgent(id = 'agent-1'): AgentCoordinatorConfig {
  return {
    kind:                 'agent',
    id,
    role:                 '',
    model:                'haiku',
    maxTurns:             3,
    systemPromptTemplate: 'Goal: {{goal}}\nYour id: {{id}}.',
    toolPermissions:      { ...DEFAULT_TOOL_PERMISSIONS },
    subagents:            [],
  };
}

function emptyConfig(topology: SwarmTopology, goal: string): SwarmConfig {
  return {
    goal,
    coordinators:    [emptyAgent('agent-1')],
    topology,
    topologyOptions: {},
    globalTokenLimit: 5_000_000,
    timeoutMs:        480_000,
  };
}

/** Walk to the SwarmConfig at the given path. Empty path = root. */
function resolveAtPath(root: SwarmConfig, path: string[]): SwarmConfig {
  let cursor: SwarmConfig = root;
  for (const segment of path) {
    const child = cursor.coordinators.find(
      (c): c is SubSwarmCoordinatorConfig => c.kind === 'subSwarm' && c.id === segment,
    );
    if (!child) throw new Error(`composer path segment not found: ${segment}`);
    cursor = child.config;
  }
  return cursor;
}

/** Walk for assignment — same as resolveAtPath but returns reference. */
function resolveForMutation(root: SwarmConfig, path: string[]): SwarmConfig {
  return resolveAtPath(root, path);
}

interface RunStatusInfo {
  status:  'idle' | 'running' | 'done' | 'error' | 'aborted';
  runId:   string | null;
  startedAt: number | null;
}

export const useComposerStore = defineStore('composer', () => {
  // ─── State ────────────────────────────────────────────────────────────────
  const tree           = ref<SwarmConfig | null>(null);
  const selectedPath   = ref<string[]>([]);
  const dirty          = ref(false);
  const validation     = ref<ValidationResult | null>(null);
  const runStatus      = ref<RunStatusInfo>({ status: 'idle', runId: null, startedAt: null });
  const runEvents      = ref<SwarmEvent[]>([]);
  const totalTokens    = ref(0);
  const loadedPresetId = ref<string | null>(null);

  // Undo/redo: bounded snapshot ring buffer.
  const past:   SwarmConfig[] = [];
  const future: SwarmConfig[] = [];
  let activeEventSource: EventSource | null = null;

  // ─── Getters ──────────────────────────────────────────────────────────────
  const currentNode = computed<SwarmConfig | null>(() => {
    if (!tree.value) return null;
    try { return resolveAtPath(tree.value, selectedPath.value); }
    catch { return null; }
  });

  const treeStats = computed<{ depth: number; nodeCount: number }>(() => {
    if (!tree.value) return { depth: 0, nodeCount: 0 };
    return measureTree(tree.value, 0);
  });

  const isReady = computed(() => tree.value !== null && validation.value?.ok !== false);

  function measureTree(cfg: SwarmConfig, depth: number): { depth: number; nodeCount: number } {
    let maxDepth = depth;
    let count    = cfg.coordinators.length;
    for (const c of cfg.coordinators) {
      if (c.kind === 'subSwarm') {
        const inner = measureTree(c.config, depth + 1);
        if (inner.depth > maxDepth) maxDepth = inner.depth;
        count += inner.nodeCount;
      }
    }
    return { depth: maxDepth, nodeCount: count };
  }

  // ─── Snapshot/undo helpers ────────────────────────────────────────────────
  function snapshot(): void {
    if (!tree.value) return;
    past.push(deepClone(tree.value));
    if (past.length > MAX_UNDO_DEPTH) past.shift();
    future.length = 0; // new mutation invalidates redo stack
  }

  function undo(): boolean {
    if (past.length === 0 || !tree.value) return false;
    future.push(deepClone(tree.value));
    if (future.length > MAX_UNDO_DEPTH) future.shift();
    tree.value = past.pop()!;
    dirty.value = true;
    return true;
  }

  function redo(): boolean {
    if (future.length === 0 || !tree.value) return false;
    past.push(deepClone(tree.value));
    if (past.length > MAX_UNDO_DEPTH) past.shift();
    tree.value = future.pop()!;
    dirty.value = true;
    return true;
  }

  const canUndo = computed(() => past.length > 0);
  const canRedo = computed(() => future.length > 0);

  // ─── Lifecycle / load actions ─────────────────────────────────────────────
  async function loadFromPreset(presetId: string): Promise<void> {
    const preset = await swarmComposerApi.getPreset(presetId);
    tree.value          = deepClone(preset.config);
    loadedPresetId.value = preset.id;
    selectedPath.value  = [];
    past.length = 0;
    future.length = 0;
    dirty.value = false;
    validation.value = null;
  }

  function loadEmpty(topology: SwarmTopology, goal = 'Insert your goal here.'): void {
    tree.value          = emptyConfig(topology, goal);
    loadedPresetId.value = null;
    selectedPath.value  = [];
    past.length = 0;
    future.length = 0;
    dirty.value = true;
    validation.value = null;
  }

  function clear(): void {
    tree.value = null;
    loadedPresetId.value = null;
    selectedPath.value = [];
    past.length = 0;
    future.length = 0;
    dirty.value = false;
    validation.value = null;
    runEvents.value = [];
    runStatus.value = { status: 'idle', runId: null, startedAt: null };
    totalTokens.value = 0;
  }

  // ─── Mutating actions (each snapshots first) ──────────────────────────────
  function setGoal(goal: string): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, selectedPath.value);
    cfg.goal = goal;
    dirty.value = true;
  }

  function setTopology(path: string[], topology: SwarmTopology): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, path);
    cfg.topology = topology;
    dirty.value = true;
  }

  function setOption<K extends keyof SwarmConfig['topologyOptions']>(
    path: string[], key: K, value: SwarmConfig['topologyOptions'][K],
  ): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, path);
    (cfg.topologyOptions as Record<string, unknown>)[key as string] = value;
    dirty.value = true;
  }

  function addCoordinator(parentPath: string[], coord: CoordinatorConfig): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, parentPath);
    cfg.coordinators.push(coord);
    dirty.value = true;
  }

  function addAgent(parentPath: string[]): string {
    if (!tree.value) return '';
    const cfg = resolveAtPath(tree.value, parentPath);
    const id = uniqueAgentId(cfg);
    addCoordinator(parentPath, emptyAgent(id));
    return id;
  }

  function addSubSwarm(parentPath: string[], topology: SwarmTopology): string {
    if (!tree.value) return '';
    const cfg = resolveAtPath(tree.value, parentPath);
    const id  = uniqueSubSwarmId(cfg);
    const sub: SubSwarmCoordinatorConfig = {
      kind:   'subSwarm',
      id,
      config: emptyConfig(topology, cfg.goal),
    };
    addCoordinator(parentPath, sub);
    return id;
  }

  function removeCoordinator(coordPath: string[]): void {
    if (!tree.value || coordPath.length === 0) return;
    snapshot();
    const lastId     = coordPath[coordPath.length - 1]!;
    const parentPath = coordPath.slice(0, -1);
    const parent     = resolveForMutation(tree.value, parentPath);
    parent.coordinators = parent.coordinators.filter(c => c.id !== lastId);
    dirty.value = true;
    // Move selection up if we deleted the selected node.
    if (selectedPath.value.join('/').startsWith(coordPath.join('/'))) {
      selectedPath.value = parentPath;
    }
  }

  function setCoordinatorPrompt(parentPath: string[], coordId: string, prompt: string): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, parentPath);
    const c = cfg.coordinators.find(x => x.id === coordId && x.kind === 'agent') as AgentCoordinatorConfig | undefined;
    if (!c) return;
    c.systemPromptTemplate = prompt;
    dirty.value = true;
  }

  function setCoordinatorField<K extends keyof AgentCoordinatorConfig>(
    parentPath: string[], coordId: string, field: K, value: AgentCoordinatorConfig[K],
  ): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, parentPath);
    const c = cfg.coordinators.find(x => x.id === coordId && x.kind === 'agent') as AgentCoordinatorConfig | undefined;
    if (!c) return;
    (c as AgentCoordinatorConfig)[field] = value;
    dirty.value = true;
  }

  function setSubSwarmFailureMode(parentPath: string[], coordId: string, mode: 'continue' | 'abort' | undefined): void {
    if (!tree.value) return;
    snapshot();
    const cfg = resolveForMutation(tree.value, parentPath);
    const c = cfg.coordinators.find(x => x.id === coordId && x.kind === 'subSwarm') as SubSwarmCoordinatorConfig | undefined;
    if (!c) return;
    if (mode === undefined) delete c.failureMode;
    else c.failureMode = mode;
    dirty.value = true;
  }

  function uniqueAgentId(cfg: SwarmConfig): string {
    let n = cfg.coordinators.length + 1;
    let id: string;
    do { id = `agent-${n++}`; } while (cfg.coordinators.some(c => c.id === id));
    return id;
  }
  function uniqueSubSwarmId(cfg: SwarmConfig): string {
    let n = cfg.coordinators.filter(c => c.kind === 'subSwarm').length + 1;
    let id: string;
    do { id = `subswarm-${n++}`; } while (cfg.coordinators.some(c => c.id === id));
    return id;
  }

  // ─── Validate / save / run ────────────────────────────────────────────────
  async function validate(): Promise<ValidationResult> {
    if (!tree.value) {
      validation.value = { ok: false, errors: [{ message: 'no tree loaded' }] };
      return validation.value;
    }
    const result = await swarmComposerApi.validate(tree.value);
    validation.value = result;
    return result;
  }

  async function saveAsPreset(name: string, category: string, tags: string[], description = ''): Promise<{ id: string }> {
    if (!tree.value) throw new Error('no tree to save');
    const id = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/(^-|-$)/g, '').slice(0, 64);
    return swarmComposerApi.createPreset({
      id, name, description, category, tags, config: deepClone(tree.value),
    });
  }

  async function runSwarm(): Promise<{ runId: string }> {
    if (!tree.value) throw new Error('no tree to run');
    const v = await validate();
    if (!v.ok) throw new Error('config validation failed: ' + (v.errors?.map(e => e.message).join('; ') ?? 'unknown'));
    runEvents.value = [];
    totalTokens.value = 0;
    const result = await swarmComposerApi.runAsync(tree.value);
    runStatus.value = { status: 'running', runId: result.runId, startedAt: Date.now() };
    subscribe(result.runId);
    return result;
  }

  function subscribe(runId: string): void {
    if (activeEventSource) activeEventSource.close();
    activeEventSource = swarmComposerApi.subscribeToRun(runId, (event) => {
      runEvents.value.push(event);
      if (runEvents.value.length > MAX_RUN_EVENTS) {
        runEvents.value.splice(0, runEvents.value.length - MAX_RUN_EVENTS);
      }
      if (event.type === 'swarm:done')      runStatus.value.status = 'done';
      if (event.type === 'swarm:error')     runStatus.value.status = 'error';
      if (event.type === 'swarm:aborted')   runStatus.value.status = 'aborted';
      if (event.type === 'tokens:update' && typeof (event.payload as { total?: number })?.total === 'number') {
        totalTokens.value = (event.payload as { total: number }).total;
      }
    }, () => {
      activeEventSource = null;
    });
  }

  function stopRun(): void {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    if (runStatus.value.runId) {
      // Best-effort abort signal to backend. If endpoint doesn't exist, ignore.
      swarmComposerApi.abortRun(runStatus.value.runId).catch(() => { /* ignore */ });
    }
    runStatus.value.status = 'aborted';
  }

  return {
    // state
    tree,
    selectedPath,
    dirty,
    validation,
    runStatus,
    runEvents,
    totalTokens,
    loadedPresetId,
    // getters
    currentNode,
    treeStats,
    isReady,
    canUndo,
    canRedo,
    // actions
    loadFromPreset,
    loadEmpty,
    clear,
    setGoal,
    setTopology,
    setOption,
    addCoordinator,
    addAgent,
    addSubSwarm,
    removeCoordinator,
    setCoordinatorPrompt,
    setCoordinatorField,
    setSubSwarmFailureMode,
    validate,
    saveAsPreset,
    runSwarm,
    stopRun,
    undo,
    redo,
  };
});

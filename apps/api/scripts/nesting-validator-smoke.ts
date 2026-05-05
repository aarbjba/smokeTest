/**
 * Standalone smoke test for the nesting validator.
 * Run via: npx tsx apps/api/scripts/nesting-validator-smoke.ts
 *
 * Exercises four representative cases:
 *   - flat config (depth 0, valid)
 *   - depth-3 nested config (valid)
 *   - depth-4 nested config (invalid — depth)
 *   - 31-node config (invalid — node count)
 */
import { validateNesting, MAX_DEPTH, MAX_NODES } from '../src/services/swarm-runtime-langgraph/nesting-validator.js';
import type { SwarmConfig, CoordinatorConfig } from '../src/swarm-schemas.js';

function agentCoord(id: string): CoordinatorConfig {
  // Cast through unknown — the smoke script doesn't need full schema validation,
  // it only feeds shapes the validator inspects (id, kind, config.coordinators).
  return {
    kind: 'agent',
    id,
    role: '',
    model: 'haiku',
    maxTurns: 1,
    systemPromptTemplate: 'x'.repeat(20),
    toolPermissions: {} as never,
    subagents: [],
  } as unknown as CoordinatorConfig;
}

function subSwarmCoord(id: string, child: SwarmConfig): CoordinatorConfig {
  return {
    kind: 'subSwarm',
    id,
    config: child,
  } as unknown as CoordinatorConfig;
}

function makeConfig(coords: CoordinatorConfig[]): SwarmConfig {
  return {
    goal: 'smoke-test',
    coordinators: coords,
    topology: 'concurrent',
    topologyOptions: {} as never,
    globalTokenLimit: 1000,
    timeoutMs: 60_000,
  } as unknown as SwarmConfig;
}

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  const status = cond ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
  if (!cond) failures += 1;
}

// ─── Case 1: flat config ─────────────────────────────────────────────────────
{
  const cfg = makeConfig([agentCoord('a'), agentCoord('b'), agentCoord('c')]);
  const r = validateNesting(cfg);
  check('flat: valid',     r.valid === true, r.errors);
  check('flat: depth=0',   r.depth === 0, { depth: r.depth });
  check('flat: 3 nodes',   r.nodeCount === 3, { nodeCount: r.nodeCount });
}

// ─── Case 2: depth-3 nested (valid) ──────────────────────────────────────────
// root depth 0 → sub-swarm depth 1 → sub-swarm depth 2 → sub-swarm depth 3 (leaves)
{
  const lvl3 = makeConfig([agentCoord('leaf-a'), agentCoord('leaf-b')]);
  const lvl2 = makeConfig([subSwarmCoord('sub3', lvl3), agentCoord('helper2')]);
  const lvl1 = makeConfig([subSwarmCoord('sub2', lvl2), agentCoord('helper1')]);
  const root = makeConfig([subSwarmCoord('sub1', lvl1), agentCoord('helper0')]);
  const r = validateNesting(root);
  check('depth-3: valid',          r.valid === true, r.errors);
  check('depth-3: depth=3',        r.depth === 3, { depth: r.depth });
  check('depth-3: total=8 nodes',  r.nodeCount === 8, { nodeCount: r.nodeCount });
}

// ─── Case 3: depth-4 nested (invalid — depth) ────────────────────────────────
{
  const lvl4 = makeConfig([agentCoord('deep')]);
  const lvl3 = makeConfig([subSwarmCoord('sub4', lvl4)]);
  const lvl2 = makeConfig([subSwarmCoord('sub3', lvl3)]);
  const lvl1 = makeConfig([subSwarmCoord('sub2', lvl2)]);
  const root = makeConfig([subSwarmCoord('sub1', lvl1)]);
  const r = validateNesting(root);
  check('depth-4: invalid',                   r.valid === false, r.errors);
  check('depth-4: errors mention depth',      r.errors.some(e => /depth/i.test(e)), r.errors);
  check(`depth-4: deepest > ${MAX_DEPTH}`,    r.depth > MAX_DEPTH, { depth: r.depth });
}

// ─── Case 4: 31 nodes (invalid — node count) ─────────────────────────────────
{
  const coords: CoordinatorConfig[] = [];
  for (let i = 0; i < 31; i++) coords.push(agentCoord(`a${i}`));
  const r = validateNesting(makeConfig(coords));
  check('31-node: invalid',                    r.valid === false, r.errors);
  check('31-node: errors mention count',       r.errors.some(e => /count|exceed/i.test(e)), r.errors);
  check(`31-node: nodeCount > ${MAX_NODES}`,   r.nodeCount > MAX_NODES, { nodeCount: r.nodeCount });
}

// ─── Bonus: self-reference ───────────────────────────────────────────────────
{
  // sub-swarm "dup" contains another sub-swarm also named "dup" → cycle.
  const inner = makeConfig([subSwarmCoord('dup', makeConfig([agentCoord('x')]))]);
  const root = makeConfig([subSwarmCoord('dup', inner)]);
  const r = validateNesting(root);
  check('self-ref: invalid',                    r.valid === false, r.errors);
  check('self-ref: errors mention cycle/self',  r.errors.some(e => /cycle|self/i.test(e)), r.errors);
}

console.log(`\n${failures === 0 ? 'OK' : 'FAILURES'}: ${failures} failed assertion(s).`);
process.exit(failures === 0 ? 0 : 1);

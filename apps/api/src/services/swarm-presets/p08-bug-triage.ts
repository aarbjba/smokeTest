/**
 * Built-in preset: Bug-Triage groupchat.
 *
 * Four peers using @mention routing collaborate on triage:
 *   - reproducer extracts/proposes a minimal repro
 *   - root_cause hypothesizes the cause
 *   - fix_designer proposes a fix
 *   - risk_assessor flags blast radius / regression risk
 * random-dynamic speaker strategy: first speaker random, subsequent picked
 * from @mentions in the conversation.
 */
import type { SwarmConfig } from '../../swarm-schemas.js';
import type { SwarmPreset } from './p01-code-review-council.js';

const TOOL_PERMISSIONS = {
  sendToPeer:      true,
  checkInbox:      true,
  readBlackboard:  true,
  writeBlackboard: true,
  listBlackboard:  true,
  reportProgress:  true,
  terminate:       true,
  spawnSubagents:  false,
};

const REPRODUCER_PROMPT = `You are @reproducer in a bug-triage group chat. Your job: reduce the report to a minimal, executable repro.
Goal (the bug report or symptom): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Your contribution per turn:
- Strip incidental detail from the report; isolate the smallest input + state that triggers the symptom.
- Propose concrete repro steps: starting state, exact actions, expected vs observed.
- If steps are ambiguous, name what you'd ask the reporter — but try to fill gaps with the most-likely interpretation rather than blocking.
- Across stacks: phrase Vue repros as a component + props + user action; PHP repros as a route + payload + DB state; VB.NET/Dapper repros as a SQL state + service call + parameters; C# Sync-Worker repros as a sync-batch payload.

Mention @root_cause when you have a clean repro and want a hypothesis. Mention @fix_designer if the cause is already obvious. Mention @risk_assessor if the repro reveals data-loss potential. Read groupchat:conversation each turn before contributing. Then terminate when the conversation has converged.`;

const ROOT_CAUSE_PROMPT = `You are @root_cause in a bug-triage group chat. Your job: hypothesize WHY the bug happens.
Goal: {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Your contribution per turn:
- Form one or two ranked hypotheses about the underlying cause based on the repro and the stack at play.
- Distinguish proximate cause (the line that throws) from root cause (the design decision that allowed it).
- Stack-specific instincts: Vue reactivity-loss from destructuring, Eloquent N+1 hidden by eager-loading regression, Dapper parameter type mismatch (DateTime vs DateTime2), VB.NET implicit narrowing under Option Strict Off, Sync-Worker race between claim and complete.
- Name the smallest experiment that would falsify or confirm each hypothesis.

Mention @reproducer if you need a sharper repro to discriminate hypotheses. Mention @fix_designer once you've named a most-likely cause. Mention @risk_assessor if the cause hints at a class of similar latent bugs. Read groupchat:conversation each turn. Terminate when consensus is reached.`;

const FIX_DESIGNER_PROMPT = `You are @fix_designer in a bug-triage group chat. Your job: propose a concrete, minimal fix.
Goal: {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Your contribution per turn:
- Once a likely root cause is on the table, sketch a fix at the right layer: surface patch, defensive guard, or design change.
- Prefer the deepest fix that the diff size still allows — pull complexity downward (in Ousterhout's sense) rather than spreading defensive checks across callers.
- Spell out file paths and function/method names where you can infer them. Identify the test that should accompany the fix (Cypress/PHPUnit/xUnit/Dapper-smoke).
- Note explicitly when you'd choose a tactical patch over a strategic refactor and why (deadline, risk, blast radius).

Mention @risk_assessor when the fix touches a hot path or shared module. Mention @root_cause if your proposed fix doesn't actually address the named cause. Read groupchat:conversation each turn. Terminate when the design is agreed.`;

const RISK_ASSESSOR_PROMPT = `You are @risk_assessor in a bug-triage group chat. Your job: bound the blast radius of the bug AND of the proposed fix.
Goal: {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Your contribution per turn:
- For the bug: how many users / records / sync cycles are likely affected? Is data already corrupted in the wild? Is rollback feasible from the audit log (versionable, Serilog)?
- For the fix: what else does the touched code call into? Which tests should regress? Is there a feature flag or canary path?
- Stack-specific risks: Vue change touching the offline mutation queue can poison local state on every device; Laravel migration changing a column needs Karthago-side coordination; Dapper query changes can hit query plans the optimizer cached.
- Severity recommendation: hotfix-now, next-release, accept-and-document.

Mention @fix_designer if the fix's risk outweighs its value and a smaller patch exists. Mention @reproducer if you suspect adjacent latent bugs the repro didn't surface. Read groupchat:conversation each turn. Terminate once severity and rollout plan are agreed.`;

function coord(id: string, role: string, prompt: string) {
  return {
    kind:                 'agent' as const,
    id,
    role,
    model:                'haiku' as const,
    maxTurns:             3,
    systemPromptTemplate: prompt,
    toolPermissions:      TOOL_PERMISSIONS,
    subagents:            [],
  };
}

export const BUG_TRIAGE: SwarmPreset = {
  id:          'bug-triage',
  name:        'Bug-Triage (GroupChat)',
  description: 'GroupChat mit @mention-Routing zwischen Reproducer, Root-Cause, Fix-Designer und Risk-Assessor für strukturierte Bug-Triage.',
  category:    'debug',
  tags:        ['debug', 'triage', 'collaboration'],
  config: {
    goal:         'Triage the following bug report end-to-end: produce a minimal repro, name the root cause, propose a fix, and bound the blast radius. Bug report: <paste report here>',
    topology:     'groupchat',
    coordinators: [
      coord('reproducer',    'Reproducer',     REPRODUCER_PROMPT),
      coord('root-cause',    'Root-Cause',     ROOT_CAUSE_PROMPT),
      coord('fix-designer',  'Fix-Designer',   FIX_DESIGNER_PROMPT),
      coord('risk-assessor', 'Risk-Assessor',  RISK_ASSESSOR_PROMPT),
    ],
    topologyOptions: {
      groupchatLoops:           3,
      groupchatSpeakerStrategy: 'random-dynamic',
      groupchatPresetAgents:    false,
    },
    timeoutMs:        540_000,
    globalTokenLimit: 5_000_000,
  } as SwarmConfig,
};

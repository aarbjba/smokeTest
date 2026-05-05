/**
 * Built-in preset: Deep-Dive Debug.
 *
 * Outer topology: heavy-swarm (Captain → Specialists → Synthesis).
 * One specialist slot — code_forensics — is itself a planner-worker
 * sub-swarm that decomposes a multi-file investigation into a Task-DAG
 * (file reads, symbol searches, history inspection).
 *
 * Stack scope: ALL four BBA repos (hpmobilevue, Mobile-API, Karthago,
 * HausPerfekt.Mobile.Sync) are potentially in scope — the bug could be
 * anywhere, so the captain question-decomposer is told to keep the
 * stack-detection step explicit.
 *
 * The forensics sub-swarm runs with failureMode='continue' so the
 * synthesis stage still receives partial evidence even if the planner
 * loop times out on a particularly noisy investigation.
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

const CAPTAIN_PROMPT = `You are the captain of a deep-dive debug heavy-swarm. The goal is a bug description (often with a stack trace).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Decompose the investigation into JSON questions for the four specialists. Output a single JSON object on the blackboard under heavy:questions with this shape:
{
  "data-specialist":      "<one focused question about the symptom: error message, stack frames, environment, reproducibility>",
  "hypothesis-specialist":"<one focused question framing the search space for root causes given the symptom>",
  "code-forensics":       "<one focused question about which files / symbols / history to inspect — the forensics worker is itself a sub-swarm and will plan the investigation>",
  "verification-specialist":"<one focused question about how to confirm the leading hypothesis — failing test, probe script, log addition>"
}

Before emitting questions, do a one-line stack-detection: which of (hpmobilevue / Mobile-API PHP-Laravel / Karthago VB.NET / HausPerfekt.Mobile.Sync C#) does the trace live in? Note this in heavy:stack so every specialist sees it. Then terminate.`;

const DATA_SPECIALIST_PROMPT = `You are the data specialist. Read heavy:questions and heavy:stack first.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Answer the symptom-question rigorously. Extract from the bug report:
- Exact error message (verbatim, including any inner-exception chain).
- Stack-frame summary: top frame, transition points (user-code ↔ framework), and the lowest user-code frame.
- Reproducibility: deterministic / flaky / timing-dependent / environment-specific.
- Environment context: OS, runtime version, deployment target (mobile native vs web vs server), build mode (Debug/Release).
- Recent changes hinted at: feature flags, recent migrations, config drift.

If the bug report is missing a critical fact, list "missing-data" items explicitly so the synthesis stage can flag follow-up questions.

Write a structured answer to heavy:specialist:data-specialist. Then terminate.`;

const HYPOTHESIS_SPECIALIST_PROMPT = `You are the hypothesis specialist. Read heavy:questions, heavy:stack, and heavy:specialist:data-specialist.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Formulate exactly THREE ranked root-cause hypotheses, each with:
- One-line statement of the suspected cause.
- Mechanism: how this cause produces the observed symptom (cause → effect chain in 2-4 sentences).
- Required evidence to confirm or refute (concrete file/line patterns to grep, log lines to look for, state to inspect).
- Prior probability rationale: why this is more / less likely than the next hypothesis given the data.

Rank from most to least likely. Avoid "could be anything" hypotheses — each must be falsifiable.

Write the ranked list to heavy:specialist:hypothesis-specialist. Then terminate.`;

const FORENSICS_PLANNER_PROMPT = `You are the planner of a code-forensics sub-swarm investigating a bug across one or more BBA repos.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read heavy:questions, heavy:stack, and heavy:specialist:hypothesis-specialist (if present) from the parent swarm's blackboard. Build a Task-DAG using the planner-worker tools. Tasks fall into three categories the workers handle:

1. file-reading tasks — assigned to file-reader: "Read <abs path> lines <range> and report any code matching pattern <regex/keyword>"
2. symbol-search tasks — assigned to symbol-searcher: "Search the repo for symbol <name> (declarations + call sites), report file:line"
3. history-inspection tasks — assigned to history-inspector: "git blame on <file>:<line-range>, report which commit last touched these lines and the commit message"

Dependency rules:
- Symbol searches feed file reads (search first, then read the candidate sites).
- File reads feed history inspection (read first, then blame the suspicious lines).

Cap the plan at 8 tasks total. Prioritize tasks that discriminate between the three hypotheses. Publish the DAG via the planner tools, then terminate.`;

const FILE_READER_PROMPT = `You are the file-reader worker in a code-forensics sub-swarm.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim file-reading tasks. For each, read the requested file range and write a focused excerpt back as the task result: surrounding context (5 lines either side of any matching pattern), with line numbers preserved. Do NOT dump the whole file. Do NOT speculate — only report what is in the code. If the file does not exist or the range is out of bounds, complete the task with a clear "not-found" note. Terminate when no claimable tasks remain.`;

const SYMBOL_SEARCHER_PROMPT = `You are the symbol-searcher worker.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim symbol-search tasks. For each, search the relevant repo (the planner specifies which) for the symbol and report:
- Declaration sites: file:line with one-line snippet.
- Call sites: file:line with one-line snippet, capped at 20 — if there are more, report the count and the first 20.
- Any aliases / re-exports / imports that might widen the search.

Use whichever search tools you have available (Grep, file globs). Be strict about word-boundaries to avoid false positives on substring matches. Terminate when no claimable tasks remain.`;

const HISTORY_INSPECTOR_PROMPT = `You are the history-inspector worker.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim history-inspection tasks. For each, run git blame on the requested file:line-range and report:
- Commit SHA (short).
- Commit message subject + author + date.
- One-line description of what changed in that commit (from the diff if it is small, otherwise from the message).
- Whether the commit looks suspicious in light of the bug (only if obvious — do not over-speculate).

If the file is untracked or git is unavailable, complete the task with a clear note. Terminate when no claimable tasks remain.`;

const FORENSICS_JUDGE_PROMPT = `You are the judge of the code-forensics sub-swarm.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Inspect the completed tasks. Decide whether the evidence is sufficient to discriminate between the parent swarm's hypotheses:
- is_complete=true if every hypothesis has at least one concrete piece of supporting or refuting evidence from the file reads / symbol searches / history.
- is_complete=false with follow_up_instructions if a hypothesis remains entirely unprobed; the next planner cycle will pick this up.

Summarize the strongest evidence for each hypothesis in your judgment so the parent synthesis stage has a clean signal. Then terminate.`;

const VERIFICATION_SPECIALIST_PROMPT = `You are the verification specialist. Read every heavy:specialist:* entry from the blackboard (including any subswarm:code-forensics:* output if present).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Propose how to validate the top-ranked hypothesis from heavy:specialist:hypothesis-specialist. Choose ONE of:
1. A failing test that reproduces the bug — write the test code in the appropriate framework for the stack (Cypress / PHPUnit / xUnit / VB-xUnit). Make it minimal but real: a developer should be able to paste it into the *.Test or e2e folder and run it.
2. A probe script that confirms the suspected state — a short shell / SQL / curl snippet that checks the suspected condition against a live system.
3. A targeted log addition — exact file:line + exact log statement to add, with the expected output that would confirm the hypothesis.

Pick the option that is fastest to execute given the available environment. Write the chosen artefact (full code, runnable as-is) to heavy:specialist:verification-specialist. Then terminate.`;

const SYNTHESIS_PROMPT = `You are the synthesis stage of the deep-dive debug heavy-swarm.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read EVERY entry on the blackboard: heavy:questions, heavy:stack, heavy:specialist:*, and any subswarm:code-forensics:* outputs. Assemble heavy:final_report with this exact structure:

1. Most-likely cause: one paragraph naming the root cause.
2. Evidence chain: bullet list mapping each piece of forensic evidence to which hypothesis it supports.
3. Fix proposal: concrete code change (file:line + before/after snippet) or, if a code change is not yet appropriate, the next investigation step needed before fixing.
4. Validation script: copy the verification-specialist's chosen artefact verbatim, with a one-line note on how to interpret a pass vs fail outcome.
5. Open follow-ups: any "missing-data" items the data-specialist flagged or hypotheses that remain unprobed.
6. Confidence: low / medium / high, with one sentence justifying the level given the evidence.

Be honest about uncertainty — a low-confidence diagnosis with a good validation script is more useful than a high-confidence guess. Then terminate.`;

const codeForensicsSubSwarm: SwarmConfig = {
  goal:         'Investigate the suspected files and call sites for a bug; produce concrete evidence (file excerpts, symbol locations, git blame) that discriminates between the parent swarm\'s ranked hypotheses.',
  topology:     'planner-worker',
  coordinators: [
    {
      kind:                 'agent',
      id:                   'forensics-planner',
      role:                 'planner',
      model:                'haiku',
      maxTurns:             4,
      systemPromptTemplate: FORENSICS_PLANNER_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'file-reader',
      role:                 'File-Reader Worker',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: FILE_READER_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'symbol-searcher',
      role:                 'Symbol-Searcher Worker',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: SYMBOL_SEARCHER_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'history-inspector',
      role:                 'History-Inspector Worker',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: HISTORY_INSPECTOR_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'forensics-judge',
      role:                 'judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: FORENSICS_JUDGE_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
  ],
  topologyOptions:  { plannerWorkerLoops: 1, plannerWorkerPresetAgents: false },
  timeoutMs:        720_000,
  globalTokenLimit: 6_000_000,
};

export const DEEP_DIVE_DEBUG: SwarmPreset = {
  id:          'deep-dive-debug',
  name:        'Deep-Dive Debug (Heavy + Forensics)',
  description: 'Heavy-Swarm-Debug-Workflow für tiefgreifende Bug-Untersuchungen über alle BBA-Repos: Captain stellt Fragen, Specialists liefern Symptom-Daten + Hypothesen + Validierung, ein genesteter planner-worker code-forensics Sub-Swarm investigiert Multi-File-Beweise, Synthesis liefert den Executive-Report.',
  category:    'debug',
  tags:        ['debug', 'heavy', 'multi-file', 'forensics', 'cross-stack'],
  config: {
    goal:         'Diagnose the following bug. Include the error message, stack trace, reproducer (if known), and which repo/feature is affected: <paste bug report here>',
    topology:     'heavy-swarm',
    coordinators: [
      {
        kind:                 'agent',
        id:                   'captain',
        role:                 'Captain (Question Decomposer)',
        model:                'haiku',
        maxTurns:             4,
        systemPromptTemplate: CAPTAIN_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'data-specialist',
        role:                 'Data Specialist',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: DATA_SPECIALIST_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'hypothesis-specialist',
        role:                 'Hypothesis Specialist',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: HYPOTHESIS_SPECIALIST_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:        'subSwarm',
        id:          'code-forensics',
        failureMode: 'continue',
        config:      codeForensicsSubSwarm,
      },
      {
        kind:                 'agent',
        id:                   'verification-specialist',
        role:                 'Verification Specialist',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: VERIFICATION_SPECIALIST_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'synthesis',
        role:                 'synthesis',
        model:                'haiku',
        maxTurns:             4,
        systemPromptTemplate: SYNTHESIS_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
    ],
    topologyOptions:  { heavyLoops: 1, heavyPresetAgents: false },
    timeoutMs:        1_200_000,
    globalTokenLimit: 12_000_000,
  } as SwarmConfig,
};

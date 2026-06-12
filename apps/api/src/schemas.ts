import { z } from 'zod';

// Board statuses mirror the AAR Jira workflow 1:1 (Backlog → Zur Entwicklung
// ausgewählt → In Arbeit → Umgesetzt → Test → Geschlossen). `pending` marks a
// todo still being fleshed out by the analyse-agent — it's hidden from the board
// (see BoardView) and surfaced only in the Pendliste view (/pending). Writeback
// skips `pending` entirely because no remote system has an analogue state.
// The canonical set + Jira mapping lives in services/jira-status.ts.
export const TodoStatus = z.enum(['backlog', 'selected', 'in_progress', 'implemented', 'test', 'done', 'pending']);

// Aufgabentypen — classifies the nature of the todo. Stored as plain TEXT on
// todos.task_type; the Zod enum is the single source of truth so the column
// stays free of CHECK constraints and we can add new types without schema
// rebuilds. Keep in sync with TASK_TYPE_LABELS in apps/web/src/types.ts.
export const TaskType = z.enum([
  'feature',
  'bug',
  'chore',
  'customer',
  'research',
  'other',
]);

// Sandbox backend selector — declared early because CreateTodoSchema below
// references it as an optional column override. The full SandboxBackendEnum
// re-export lower in the file is the same value (kept for readability of the
// sandbox-related section).
const SandboxBackendShape = z.enum(['docker-lp03', 'aws-microvm']);

export const CreateTodoSchema = z.object({
  title: z.string().min(1).max(500),
  description: z.string().max(20_000).optional().default(''),
  status: TodoStatus.optional().default('backlog'),
  priority: z.number().int().min(1).max(4).optional().default(2),
  tags: z.array(z.string().max(50)).optional().default([]),
  due_date: z.string().datetime().nullable().optional(),
  working_directory: z.string().max(1000).nullable().optional(),
  task_type: TaskType.optional().default('other'),
  // Subtasks attached at todo creation. Strings stay supported for callers that
  // still ship the legacy JSON-of-titles shape (AI reformulation, older clients);
  // objects let the new editor hand over a description and an optional link to
  // an existing todo in the same payload.
  subtasks: z.array(
    z.union([
      z.string().min(1).max(500),
      z.object({
        title: z.string().min(1).max(500),
        description: z.string().max(5_000).optional().default(''),
        linked_todo_id: z.number().int().positive().nullable().optional(),
      }),
    ]),
  ).max(100).optional(),
  // Per-todo preprompt override. NULL = fall back to global setting. Max
  // 50k mirrors the runtime cap in the agent-start schema below.
  preprompt: z.string().max(50_000).nullable().optional(),
  // Paths relative to working_directory that the user has recently inserted
  // via `@` syntax in the agent prompt. Capped at 200 entries.
  saved_paths: z.array(z.string().max(1000)).max(200).nullable().optional(),
  // Sandbox per-todo overrides. NULL clears the override so the global
  // setting (sandbox.default_*) applies at run time. `sandbox_status` and
  // `sandbox_pr_url` are written by the runner only — intentionally not
  // exposed here so the UI can't forge run state.
  branch_name: z.string().max(200).nullable().optional(),
  base_branch: z.string().max(200).nullable().optional(),
  test_command: z.string().max(500).nullable().optional(),
  sandbox_timeout_min: z.number().int().min(1).max(240).nullable().optional(),
  sandbox_max_turns: z.number().int().min(1).max(200).nullable().optional(),
  // Repo assignment for locally-created todos (no GitHub source_ref).
  // Format `owner/name`; validated shallowly here and more strictly in the
  // runner. Max 200 mirrors source_ref.
  sandbox_repo: z.string().max(200).regex(/^[^\s/]+\/[^\s/]+$/, 'must be owner/name').nullable().optional(),
  // Per-todo backend override. NULL clears the override so the global
  // `settings.sandbox.default_backend` applies at run time.
  sandbox_backend: SandboxBackendShape.nullable().optional(),
});

export const UpdateTodoSchema = CreateTodoSchema.partial();

export const AgentRunSchema = z.object({
  prompt: z.string().min(1).max(50_000),
  cwd: z.string().min(1).max(1000),
  todoId: z.number().int().positive().nullable().optional(),
});

export const SnippetSchema = z.object({
  title: z.string().max(200).optional().default(''),
  language: z.string().max(30).optional().default('markdown'),
  content: z.string().max(100_000).optional().default(''),
  position: z.number().int().optional().default(0),
});

export const CreateSubtaskSchema = z.object({
  todo_id: z.number().int().positive(),
  title: z.string().min(1).max(500),
  description: z.string().max(5_000).optional().default(''),
  // Optional link to an existing todo. When set, the subtask's local `done`
  // flag is ignored — completion is derived from the linked todo's status.
  linked_todo_id: z.number().int().positive().nullable().optional(),
  suggested: z.boolean().optional().default(false),
});

export const UpdateSubtaskSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(5_000).optional(),
  done: z.union([z.boolean(), z.number().int().min(0).max(1)]).optional(),
  position: z.number().int().min(0).optional(),
  suggested: z.boolean().optional(),
  // Pass null to clear the link.
  linked_todo_id: z.number().int().positive().nullable().optional(),
});

export const CreateAnalysisSchema = z.object({
  todo_id: z.number().int().positive(),
  content: z.string().min(1).max(100_000),
});

export const ReorderSubtasksSchema = z.object({
  todo_id: z.number().int().positive(),
  ordered_ids: z.array(z.number().int().positive()),
});

export const RecurrenceFrequency = z.enum(['daily', 'weekdays', 'weekly', 'monthly']);

export const CreateRecurrenceSchema = z.object({
  title: z.string().min(1).max(500),
  description: z.string().max(10_000).optional().default(''),
  tags: z.array(z.string().max(50)).optional().default([]),
  priority: z.number().int().min(1).max(4).optional().default(2),
  frequency: RecurrenceFrequency,
  time_of_day: z.string().regex(/^\d{2}:\d{2}$/, 'HH:MM').optional().default('08:00'),
  enabled: z.boolean().optional().default(true),
});

export const UpdateRecurrenceSchema = CreateRecurrenceSchema.partial();

export const BulkTodoSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(500),
  // delete = soft delete (move to Papierkorb), restore = unmark, purge = permanent delete
  action: z.enum(['move', 'tag', 'delete', 'restore', 'purge']),
  payload: z
    .object({
      status: TodoStatus.optional(),
      tag: z.string().min(1).max(50).optional(),
    })
    .optional()
    .default({}),
});

export const PomodoroStartSchema = z.object({
  todo_id: z.number().int().positive().nullable().optional(),
  mode: z.enum(['work', 'break']),
});

export const PomodoroEndSchema = z.object({
  duration_seconds: z.number().int().min(0),
  completed: z.boolean(),
});

// A single MCP server config entry attached to a todo. Shape matches what
// Claude CLI's --mcp-config expects (minus the outer mcpServers wrapper).
export const McpServerSchema = z.object({
  name: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, 'alphanumeric/underscore/hyphen only'),
  command: z.string().min(1).max(500),
  args: z.array(z.string().max(500)).max(32).optional().default([]),
  env: z.record(z.string().max(2000)).optional().default({}),
});

export const McpServersSchema = z.array(McpServerSchema).max(20);

export const GitHubConfigSchema = z.object({
  token: z.string().min(10).optional(),
  repos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'must be owner/name')).default([]),
});

export const JiraConfigSchema = z.object({
  token: z.string().min(10).optional(),
  baseUrl: z.string().url().optional().or(z.literal('')),
  email: z.string().email().optional().or(z.literal('')),
  jql: z.string().max(2000).default(''),
});

export const RepoMappingSource = z.enum(['github', 'jira']);

// `key` is provider-specific: `owner/name` for GitHub (matches the format stored in
// GitHubConfig.repos), Jira project key (e.g. `AAR`) for Jira — parsed from issue keys
// like `AAR-1163`.
export const CreateRepoMappingSchema = z.object({
  source: RepoMappingSource,
  key: z.string().min(1).max(200),
  local_path: z.string().min(1).max(1000),
});

export const UpdateRepoMappingSchema = CreateRepoMappingSchema.partial();

// Automation queue. A todo is "queued" when queue_position is non-NULL;
// the queue runner picks the lowest position with status='backlog' and spawns
// a Claude session the same way the Details-page Start button does.
export const EnqueueSchema = z.object({
  prompt: z.string().max(50_000).optional().default(''),
  attachmentIds: z.array(z.number().int().positive()).max(100).optional().default([]),
});

export const UpdateQueueItemSchema = z.object({
  prompt: z.string().max(50_000).optional(),
  attachmentIds: z.array(z.number().int().positive()).max(100).optional(),
});

export const ReorderQueueSchema = z.object({
  ordered_ids: z.array(z.number().int().positive()),
});

// Sandbox "In Sandbox starten" — launches a hardened container on lp03 that
// clones the repo, runs Claude autonomously, and opens a draft PR on success.
// sandbox_status is written by the runner; validation happens in Zod (same
// constraint-less-column pattern as task_type) so new states don't need a
// schema rebuild.
export const SandboxStatusEnum = z.enum([
  'idle',
  'queued',
  'running',
  'pushed',
  'failed',
  'no_test',
  'no_changes',
]);

// Backend selector — picks where the sandbox container runs. Persisted on
// `todos.sandbox_backend` (per-todo override) and `settings.sandbox.default_backend`
// (global default). Source of truth for both the API payload and the runner's
// dispatcher (services/sandbox-runner.ts: SandboxBackend).
export const SandboxBackendEnum = SandboxBackendShape;

export const SandboxStartSchema = z.object({
  prompt: z.string().min(1).max(50_000),
  attachmentIds: z.array(z.number().int().positive()).max(100).optional().default([]),
  includeAnalyses: z.boolean().optional(),
  includeSnippets: z.boolean().optional(),
  branchName: z.string().min(1).max(200).optional(),
  baseBranch: z.string().min(1).max(200).optional(),
  testCommand: z.string().max(500).nullable().optional(),
  maxTurns: z.number().int().min(1).max(200).optional(),
  timeoutMin: z.number().int().min(1).max(240).optional(),
  // Optional one-shot override for this run; if omitted the runner falls back
  // to the per-todo column then the global default setting.
  backend: SandboxBackendEnum.optional(),
});

// ─── Autonomous agent ────────────────────────────────────────────────────────

export const TriggerType = z.enum([
  'github-new-issue',
  'jira-new-issue',
  'email-imap',
  'email-webhook',
  'cron',
]);
export type TriggerType = z.infer<typeof TriggerType>;

// Phase FSM for pending_events. Mirrors the CHECK in db.ts; the Zod enum is
// kept in sync by hand. Terminal states: 'done', 'dead'. Error is recoverable
// (the dispatcher reschedules with backoff up to 5 attempts before flipping
// to 'dead').
export const PendingEventPhase = z.enum([
  'pending',
  'classifying',
  'classified',
  'dispatching',
  'running',
  'finalizing',
  'done',
  'error',
  'dead',
]);
export type PendingEventPhase = z.infer<typeof PendingEventPhase>;

export const ClassificationCategory = z.enum([
  'bug', 'feature_request', 'damage_report', 'incident', 'question', 'spam', 'noise', 'other',
]);
export const ClassificationSeverity = z.enum(['low', 'medium', 'high', 'critical']);
export const ClassificationUrgency  = z.enum(['low', 'medium', 'high']);

// Imported lazily to avoid a cycle — Swarm schemas import from this file too.
// The literal list mirrors apps/api/src/swarm-schemas.ts:114. Kept in sync by
// hand; the build will fail visibly if a topology disappears.
export const SwarmTopologyHint = z.enum([
  'concurrent', 'debate-with-judge', 'mixture-of-agents', 'majority-voting',
  'sequential', 'hierarchical', 'planner-worker', 'round-robin', 'council-as-judge',
  'groupchat', 'heavy-swarm', 'agent-rearrange', 'graph-workflow',
]);

export const ClassificationSchema = z.object({
  category:      ClassificationCategory,
  severity:      ClassificationSeverity,
  urgency:       ClassificationUrgency,
  topology_hint: SwarmTopologyHint.optional(),
  summary:       z.string().max(280),
  rationale:     z.string().max(500),
});
export type Classification = z.infer<typeof ClassificationSchema>;

// Output actions a subscription runs after a swarm finishes. Discriminated
// union so each action type can carry its own config.
export const OutputActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('create_todo') }),
  z.object({
    type:    z.literal('notify_human'),
    channel: z.enum(['web', 'email']).default('web'),
  }),
]);
export type OutputAction = z.infer<typeof OutputActionSchema>;

// Provider-config shape per trigger type. Stored encrypted-on-disk for IMAP
// secrets; the dispatcher decrypts via crypto.ts before connecting.
export const CronProviderConfig = z.object({
  frequency:    z.enum(['daily', 'weekdays', 'weekly', 'monthly']),
  time_of_day:  z.string().regex(/^\d{2}:\d{2}$/, 'HH:MM').default('08:00'),
  prompt:       z.string().max(2000).default('Periodic check'),
});

export const ImapProviderConfig = z.object({
  host:    z.string().min(1).max(255),
  port:    z.number().int().min(1).max(65535).default(993),
  secure:  z.boolean().default(true),
  user:    z.string().min(1).max(255),
  password_enc: z.string().optional(),  // populated server-side from plaintext
  password_iv:  z.string().optional(),
  password_tag: z.string().optional(),
  mailbox: z.string().max(255).default('INBOX'),
  poll_interval_min: z.number().int().min(1).max(1440).default(5),
});

export const WebhookProviderConfig = z.object({
  hmac_secret_enc: z.string().optional(),
  hmac_secret_iv:  z.string().optional(),
  hmac_secret_tag: z.string().optional(),
});

export const GithubProviderConfig = z.object({
  // Optional repo filter; when set, only matching `owner/name` repos enqueue.
  repos_allowlist: z.array(z.string()).max(50).default([]),
});
export const JiraProviderConfig = z.object({
  projects_allowlist: z.array(z.string()).max(50).default([]),
});

export const CreateTriggerSubscriptionSchema = z.object({
  trigger_type:   TriggerType,
  name:           z.string().max(200).default(''),
  classifier_id:  z.string().max(50).default('default'),
  output_actions: z.array(OutputActionSchema).default([]),
  // We don't tightly type provider_config here — each trigger uses its own
  // shape (see CronProviderConfig etc.) and the route handler validates it
  // against the correct shape after the trigger_type is known.
  provider_config: z.record(z.unknown()).default({}),
  // For 'imap-email' subscriptions the route accepts a plaintext password
  // and encrypts it via crypto.ts before persisting. Optional otherwise.
  imap_password: z.string().max(500).optional(),
  // For 'email-webhook' subscriptions the route accepts a plaintext HMAC
  // secret and encrypts it before persisting.
  webhook_hmac_secret: z.string().max(500).optional(),
  enabled: z.boolean().default(true),
});

export const UpdateTriggerSubscriptionSchema = CreateTriggerSubscriptionSchema.partial();

// Public-test endpoint payload — inserts a synthetic pending_event so the
// pipeline can be exercised without any external system.
export const SyntheticTriggerPayloadSchema = z.object({
  subscription_id: z.number().int().positive().optional(),
  trigger_type:    TriggerType.optional(),
  source_ref:      z.string().max(500).optional(),
  payload:         z.record(z.unknown()),
});

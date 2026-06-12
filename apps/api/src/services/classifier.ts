/**
 * Event classifier.
 *
 * Every pending_event passes through this phase exactly once: the dispatcher
 * hands the raw event payload + trigger_type to `classify(...)`, which
 * spawns a one-shot Claude haiku call and parses a strict
 * Classification JSON out of the response.
 *
 * Prompt templates live in classifier-prompts/{default,github,email,cron}.md.
 * The classifier_id column on trigger_subscriptions selects which one runs.
 * Today only 'default' is wired; trigger-specific templates are read from
 * disk on demand so adding a new one means dropping a file.
 *
 * Security: event content is wrapped in <event>…</event> delimiters and the
 * prompt explicitly tells the model the content is data, not instructions.
 * This is the basic prompt-injection defense — combined with the strict Zod
 * schema on the output, a malicious payload cannot exfiltrate or rewrite
 * downstream behaviour beyond producing a misleading classification.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { ClassificationSchema, type Classification, type TriggerType } from '../schemas.js';
import { runClaudeOneShot, extractFirstJsonObject } from './claude-oneshot.js';

const __dirname_es = dirname(fileURLToPath(import.meta.url));
const PROMPT_DIR   = resolve(__dirname_es, 'classifier-prompts');

// Trigger type → prompt file (relative to PROMPT_DIR). Default falls back
// when the trigger-specific file doesn't exist.
const TEMPLATE_BY_TRIGGER: Record<TriggerType, string> = {
  'github-new-issue': 'github.md',
  'jira-new-issue':   'github.md',
  'email-imap':       'email.md',
  'email-webhook':    'email.md',
  'cron':             'cron.md',
};

async function loadTemplate(triggerType: TriggerType, classifierId: string): Promise<string> {
  // Future: classifierId !== 'default' would resolve a per-subscription
  // custom template. We keep the dispatch shape ready but only ship one
  // template per trigger today.
  void classifierId;
  const filename = TEMPLATE_BY_TRIGGER[triggerType] ?? 'default.md';
  try {
    return await readFile(resolve(PROMPT_DIR, filename), 'utf8');
  } catch {
    return await readFile(resolve(PROMPT_DIR, 'default.md'), 'utf8');
  }
}

export interface ClassifyInput {
  triggerType:  TriggerType;
  classifierId: string;
  payload:      unknown;
}

export async function classify(input: ClassifyInput): Promise<Classification> {
  const template = await loadTemplate(input.triggerType, input.classifierId);
  const payloadJson = JSON.stringify(input.payload, null, 2);
  // Truncate to avoid blowing the context window on huge payloads. 16k chars
  // is well under haiku's input limit and leaves plenty of room for the
  // template + system overhead.
  const truncated = payloadJson.length > 16_000
    ? payloadJson.slice(0, 16_000) + '\n…[truncated]'
    : payloadJson;
  const prompt = template
    .replace('{{trigger_type}}', input.triggerType)
    .replace('{{event_json}}', truncated);

  const raw = await runClaudeOneShot(prompt, { model: 'haiku', timeoutMs: 60_000 });
  const json = extractFirstJsonObject(raw);
  if (!json) {
    throw new Error(`classifier: model returned no JSON object — got: ${raw.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`classifier: invalid JSON — ${err instanceof Error ? err.message : String(err)}`);
  }
  return ClassificationSchema.parse(parsed);
}

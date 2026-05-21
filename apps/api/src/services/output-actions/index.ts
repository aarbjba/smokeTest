import { OutputActionSchema, type OutputAction } from '../../schemas.js';
import type { OutputActionContext, OutputActionHandler } from './types.js';
import { createTodoAction } from './create-todo.js';
import { notifyHumanAction } from './notify-human.js';

const REGISTRY: Record<OutputAction['type'], OutputActionHandler> = {
  create_todo:  createTodoAction,
  notify_human: notifyHumanAction,
};

/**
 * Run the registered output actions for a finished swarm run. Failures are
 * isolated: one action throwing does not block the others, so a misconfigured
 * notification channel cannot prevent the todo from being created.
 */
export async function runOutputActions(
  rawActions: unknown,
  ctx: OutputActionContext,
): Promise<{ ran: number; failed: number; errors: string[] }> {
  let parsed: OutputAction[] = [];
  try {
    const raw = typeof rawActions === 'string' ? JSON.parse(rawActions) : rawActions;
    if (Array.isArray(raw)) {
      parsed = raw.map((a) => OutputActionSchema.parse(a));
    }
  } catch (err) {
    return { ran: 0, failed: 0, errors: [`output_actions parse: ${err instanceof Error ? err.message : String(err)}`] };
  }

  let ran = 0;
  let failed = 0;
  const errors: string[] = [];
  for (const action of parsed) {
    const handler = REGISTRY[action.type];
    if (!handler) {
      failed++;
      errors.push(`unknown action: ${action.type}`);
      continue;
    }
    try {
      await handler.run(action, ctx);
      ran++;
    } catch (err) {
      failed++;
      errors.push(`${action.type}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ran, failed, errors };
}

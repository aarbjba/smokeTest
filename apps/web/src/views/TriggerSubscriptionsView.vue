<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import { api } from '../api';
import {
  TRIGGER_TYPE_LABELS,
  type TriggerSubscription,
  type TriggerType,
  type OutputAction,
} from '../types';

const subs = ref<TriggerSubscription[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const editing = ref<EditState | null>(null);
const testingId = ref<number | null>(null);
const testResult = ref<string | null>(null);

interface EditState {
  id: number | null;
  trigger_type: TriggerType;
  name: string;
  classifier_id: string;
  enabled: boolean;
  output_create_todo: boolean;
  output_notify_human: boolean;
  notify_channel: 'web' | 'email';
  // Provider-config — fields surfaced by trigger type. We keep the full record
  // around so we don't lose fields when editing a different trigger type.
  // Loose any-shape because the form binds different fields per trigger type;
  // the server validates the precise shape against the trigger_type-specific
  // Zod schema (CronProviderConfig | ImapProviderConfig | ...).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  provider_config: Record<string, any>;
  imap_password: string;
  webhook_hmac_secret: string;
}

function blankState(triggerType: TriggerType = 'github-new-issue'): EditState {
  return {
    id: null,
    trigger_type: triggerType,
    name: '',
    classifier_id: 'default',
    enabled: true,
    output_create_todo: true,
    output_notify_human: true,
    notify_channel: 'web',
    provider_config: defaultProviderConfig(triggerType),
    imap_password: '',
    webhook_hmac_secret: '',
  };
}

function defaultProviderConfig(triggerType: TriggerType): Record<string, unknown> {
  if (triggerType === 'cron') {
    return { frequency: 'daily', time_of_day: '08:00', prompt: 'Periodischer Check' };
  }
  if (triggerType === 'email-imap') {
    return { host: '', port: 993, secure: true, user: '', mailbox: 'INBOX', poll_interval_min: 5 };
  }
  if (triggerType === 'email-webhook') return {};
  if (triggerType === 'github-new-issue') return { repos_allowlist: [] };
  if (triggerType === 'jira-new-issue')  return { projects_allowlist: [] };
  return {};
}

async function load() {
  loading.value = true;
  error.value = null;
  try {
    const data = await api.triggers.list();
    subs.value = data.subscriptions;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function startNew() {
  editing.value = blankState();
  testResult.value = null;
}

function startEdit(s: TriggerSubscription) {
  testResult.value = null;
  const createTodo = s.output_actions.some((a) => a.type === 'create_todo');
  const notify     = s.output_actions.find((a): a is Extract<OutputAction, { type: 'notify_human' }> => a.type === 'notify_human');
  editing.value = {
    id: s.id,
    trigger_type: s.trigger_type,
    name: s.name,
    classifier_id: s.classifier_id,
    enabled: s.enabled,
    output_create_todo:  createTodo,
    output_notify_human: !!notify,
    notify_channel: notify?.channel ?? 'web',
    provider_config: { ...s.provider_config },
    imap_password: '',
    webhook_hmac_secret: '',
  };
}

function switchTriggerType(t: TriggerType) {
  if (!editing.value) return;
  editing.value.trigger_type = t;
  editing.value.provider_config = defaultProviderConfig(t);
}

async function save() {
  if (!editing.value) return;
  const e = editing.value;
  const output_actions: OutputAction[] = [];
  if (e.output_create_todo) output_actions.push({ type: 'create_todo' });
  if (e.output_notify_human) output_actions.push({ type: 'notify_human', channel: e.notify_channel });

  const cleanedProvider: Record<string, unknown> = { ...e.provider_config };
  for (const key of ['repos_allowlist', 'projects_allowlist'] as const) {
    const v = cleanedProvider[key];
    if (Array.isArray(v)) {
      cleanedProvider[key] = (v as string[]).map(s => s.trim()).filter(Boolean);
    }
  }

  const payload = {
    trigger_type: e.trigger_type,
    name: e.name,
    classifier_id: e.classifier_id,
    enabled: e.enabled,
    output_actions,
    provider_config: cleanedProvider,
    ...(e.imap_password ? { imap_password: e.imap_password } : {}),
    ...(e.webhook_hmac_secret ? { webhook_hmac_secret: e.webhook_hmac_secret } : {}),
  };

  try {
    if (e.id !== null) {
      await api.triggers.update(e.id, payload);
    } else {
      await api.triggers.create(payload);
    }
    editing.value = null;
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

async function remove(s: TriggerSubscription) {
  if (!confirm(`Subscription "${s.name || s.trigger_type}" wirklich löschen?`)) return;
  await api.triggers.remove(s.id);
  await load();
}

async function sendTest(s: TriggerSubscription) {
  testingId.value = s.id;
  testResult.value = null;
  try {
    const payload = examplePayload(s.trigger_type);
    const r = await api.triggers.test({ subscription_id: s.id, payload });
    testResult.value = `Pending event #${r.pending_event_id} enqueued (source_ref=${r.source_ref}).`;
  } catch (err) {
    testResult.value = err instanceof Error ? err.message : String(err);
  } finally {
    testingId.value = null;
  }
}

function examplePayload(t: TriggerType): Record<string, unknown> {
  if (t === 'github-new-issue') {
    return {
      kind: 'issue',
      repo: 'acme/example',
      number: 42,
      title: 'Beispielfehler: Upload schlägt fehl',
      body: 'Beim Hochladen großer Dateien stürzt der Server ab. Reproduzierbar mit 200 MB.',
      url: 'https://github.com/acme/example/issues/42',
    };
  }
  if (t === 'jira-new-issue') {
    return {
      key: 'EX-101',
      title: 'Beispiel: Performance-Regression',
      body: 'Seit dem letzten Deployment fällt der Throughput um 30%.',
      url: 'https://example.atlassian.net/browse/EX-101',
    };
  }
  if (t === 'cron') {
    return { scheduled_for: new Date().toISOString(), prompt: 'Wöchentlicher Statusbericht' };
  }
  return {
    from:    'kunde@example.com',
    subject: 'Hilfe — Maschine startet nicht',
    body:    'Hallo, unsere Werkbank-Maschine startet seit heute Morgen nicht mehr. Können Sie helfen?',
  };
}

const triggerTypes: TriggerType[] = ['github-new-issue', 'jira-new-issue', 'email-imap', 'email-webhook', 'cron'];

const isCron     = computed(() => editing.value?.trigger_type === 'cron');
const isImap     = computed(() => editing.value?.trigger_type === 'email-imap');
const isWebhook  = computed(() => editing.value?.trigger_type === 'email-webhook');
const isGithub   = computed(() => editing.value?.trigger_type === 'github-new-issue');
const isJira     = computed(() => editing.value?.trigger_type === 'jira-new-issue');
</script>

<template>
  <div class="trigger-subs">
    <header class="ts-header">
      <h1>⚡ Auslöser</h1>
      <div class="ts-actions">
        <button class="ghost" @click="load">⟳ Neu laden</button>
        <button class="primary" @click="startNew">+ Neuer Auslöser</button>
      </div>
    </header>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="testResult" class="info-banner">{{ testResult }}</div>

    <div v-if="loading && subs.length === 0" class="ts-empty">Lade…</div>
    <table v-else-if="subs.length > 0" class="ts-table">
      <thead>
        <tr>
          <th>Aktiv</th>
          <th>Name</th>
          <th>Typ</th>
          <th>Klassifizierer</th>
          <th>Aktionen</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="s in subs" :key="s.id">
          <td>{{ s.enabled ? '✓' : '—' }}</td>
          <td>{{ s.name || `Sub #${s.id}` }}</td>
          <td>{{ TRIGGER_TYPE_LABELS[s.trigger_type] }}</td>
          <td>{{ s.classifier_id }}</td>
          <td>
            <span v-for="a in s.output_actions" :key="a.type" class="ts-action-tag">
              {{ a.type === 'create_todo' ? 'create_todo' : `notify(${a.channel})` }}
            </span>
          </td>
          <td class="ts-row-actions">
            <button class="ghost small" @click="startEdit(s)">Bearbeiten</button>
            <button class="ghost small" :disabled="testingId === s.id" @click="sendTest(s)">
              {{ testingId === s.id ? '…' : 'Test-Event' }}
            </button>
            <button class="ghost small danger" @click="remove(s)">Löschen</button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="ts-empty">
      Noch keine Auslöser konfiguriert. Lege einen an, um den autonomen Pipeline-Test zu starten.
    </div>

    <!-- Edit dialog (inline) -->
    <div v-if="editing" class="ts-dialog">
      <div class="ts-dialog-inner">
        <h2>{{ editing.id === null ? 'Neuer Auslöser' : 'Auslöser bearbeiten' }}</h2>

        <label>Name</label>
        <input v-model="editing.name" placeholder="z.B. Acme-Bug-Triage" />

        <label>Trigger-Typ</label>
        <select :value="editing.trigger_type" @change="switchTriggerType(($event.target as HTMLSelectElement).value as TriggerType)">
          <option v-for="t in triggerTypes" :key="t" :value="t">{{ TRIGGER_TYPE_LABELS[t] }}</option>
        </select>

        <label>Klassifizierer-ID</label>
        <input v-model="editing.classifier_id" placeholder="default" />

        <fieldset>
          <legend>Output-Aktionen</legend>
          <label class="ts-check"><input type="checkbox" v-model="editing.output_create_todo" /> Todo erstellen</label>
          <label class="ts-check"><input type="checkbox" v-model="editing.output_notify_human" /> Person benachrichtigen</label>
          <div v-if="editing.output_notify_human" class="ts-indent">
            <label>Kanal</label>
            <select v-model="editing.notify_channel">
              <option value="web">Web</option>
              <option value="email">E-Mail (deferred)</option>
            </select>
          </div>
        </fieldset>

        <fieldset>
          <legend>Provider-Konfiguration</legend>
          <template v-if="isCron">
            <label>Frequenz</label>
            <select v-model="editing.provider_config.frequency">
              <option value="daily">täglich</option>
              <option value="weekdays">werktäglich</option>
              <option value="weekly">wöchentlich</option>
              <option value="monthly">monatlich</option>
            </select>
            <label>Uhrzeit (HH:MM)</label>
            <input v-model="editing.provider_config.time_of_day" placeholder="08:00" />
            <label>Prompt</label>
            <textarea v-model="editing.provider_config.prompt" rows="3" />
          </template>
          <template v-else-if="isImap">
            <label>Host</label><input v-model="editing.provider_config.host" />
            <label>Port</label><input v-model.number="editing.provider_config.port" type="number" />
            <label>Benutzer</label><input v-model="editing.provider_config.user" />
            <label>Passwort {{ editing.id !== null ? '(leer lassen = unverändert)' : '' }}</label>
            <input v-model="editing.imap_password" type="password" />
            <label>Mailbox</label><input v-model="editing.provider_config.mailbox" />
            <label>Poll-Intervall (min)</label>
            <input v-model.number="editing.provider_config.poll_interval_min" type="number" />
          </template>
          <template v-else-if="isWebhook">
            <label>HMAC Secret {{ editing.id !== null ? '(leer lassen = unverändert)' : '' }}</label>
            <input v-model="editing.webhook_hmac_secret" type="password" />
            <p class="ts-hint">Webhook-URL: <code>/api/triggers/email/webhook</code></p>
          </template>
          <template v-else-if="isGithub">
            <p class="ts-hint">
              Trigger feuert für jedes neu importierte GitHub-Issue. Optional: Repo-Allowlist
              (eine Zeile pro <code>owner/name</code>):
            </p>
            <textarea
              :value="(editing.provider_config.repos_allowlist as string[] | undefined)?.join('\n') ?? ''"
              @input="editing.provider_config.repos_allowlist = ($event.target as HTMLTextAreaElement).value.split('\n')"
              rows="3"
            />
          </template>
          <template v-else-if="isJira">
            <p class="ts-hint">
              Trigger feuert für jedes neu importierte Jira-Issue. Optional: Projekt-Allowlist
              (z.B. <code>EX, BUG</code>):
            </p>
            <textarea
              :value="(editing.provider_config.projects_allowlist as string[] | undefined)?.join('\n') ?? ''"
              @input="editing.provider_config.projects_allowlist = ($event.target as HTMLTextAreaElement).value.split('\n')"
              rows="3"
            />
          </template>
        </fieldset>

        <label class="ts-check">
          <input type="checkbox" v-model="editing.enabled" /> aktiviert
        </label>

        <div class="ts-dialog-actions">
          <button class="ghost" @click="editing = null">Abbrechen</button>
          <button class="primary" @click="save">Speichern</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.trigger-subs {
  padding: 1.5rem;
  max-width: 1200px;
  margin: 0 auto;
}
.ts-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; }
.ts-header h1 { margin: 0; font-size: 1.5rem; }
.ts-actions { display: flex; gap: 0.5rem; }
.ts-table {
  width: 100%;
  border-collapse: collapse;
  background: var(--color-surface, #fff);
  border: 1px solid var(--color-border, #ddd);
  border-radius: 4px;
}
.ts-table th, .ts-table td {
  padding: 0.5rem 0.75rem;
  text-align: left;
  border-bottom: 1px solid var(--color-border, #eee);
}
.ts-row-actions { display: flex; gap: 0.5rem; }
.ts-action-tag {
  display: inline-block;
  margin-right: 0.25rem;
  padding: 0.1rem 0.4rem;
  background: var(--color-surface-alt, #eee);
  border-radius: 3px;
  font-size: 0.8rem;
}
.ts-empty {
  padding: 2rem;
  text-align: center;
  color: var(--color-text-muted, #999);
  background: var(--color-surface, #f5f5f5);
  border-radius: 4px;
}
.ts-dialog {
  position: fixed; inset: 0; background: rgba(0,0,0,0.4);
  display: flex; align-items: center; justify-content: center; z-index: 100;
}
.ts-dialog-inner {
  background: var(--color-surface, #fff);
  padding: 1.5rem;
  border-radius: 6px;
  width: min(560px, 92vw);
  max-height: 90vh;
  overflow-y: auto;
}
.ts-dialog-inner h2 { margin-top: 0; }
.ts-dialog-inner label {
  display: block; margin-top: 0.75rem; font-size: 0.85rem; font-weight: 600;
}
.ts-dialog-inner input, .ts-dialog-inner select, .ts-dialog-inner textarea {
  width: 100%; padding: 0.4rem; box-sizing: border-box;
  border: 1px solid var(--color-border, #ccc); border-radius: 3px;
}
.ts-dialog-inner fieldset {
  margin-top: 1rem;
  padding: 0.75rem;
  border: 1px solid var(--color-border, #ddd);
  border-radius: 4px;
}
.ts-dialog-inner legend { font-weight: 600; padding: 0 0.25rem; }
.ts-dialog-actions {
  display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 1rem;
}
.ts-check { display: flex; align-items: center; gap: 0.5rem; font-weight: normal !important; }
.ts-indent { margin-left: 1.5rem; }
.ts-hint { font-size: 0.85rem; color: var(--color-text-muted, #999); }
.error-banner {
  padding: 0.75rem; background: #f8d7da; color: #721c24;
  border-radius: 4px; margin-bottom: 1rem;
}
.info-banner {
  padding: 0.75rem; background: #d1ecf1; color: #0c5460;
  border-radius: 4px; margin-bottom: 1rem;
}
</style>

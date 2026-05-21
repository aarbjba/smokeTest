<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { api } from '../api';
import type { SwarmRunMeta, SwarmAgentMeta, SwarmTokenSummary, SwarmBlackboardEntry, SwarmConfig } from '../types';
import { SWARM_RUN_STATUS_LABELS, SWARM_RUN_STATUS_COLOR } from '../types';

const router = useRouter();
const route = useRoute();

const runId = route.params.id as string;

const loading = ref(true);
const error = ref<string | null>(null);

type RunDetail = SwarmRunMeta & { config: SwarmConfig };
const run = ref<RunDetail | null>(null);
const agents = ref<SwarmAgentMeta[]>([]);
const tokenSummary = ref<SwarmTokenSummary[]>([]);
const eventCount = ref(0);
const blackboardKeyCount = ref(0);

const blackboardEntries = ref<SwarmBlackboardEntry[]>([]);
const bbLoading = ref(false);

// Replay state
const replayEvents = ref<Array<{ type: string; agentId?: string; _ts?: number; [k: string]: unknown }>>([]);
const replaying = ref(false);
const replayDone = ref(false);
const replaySpeed = ref(1);
let replayEvtSource: EventSource | null = null;
const replayEl = ref<HTMLDivElement | null>(null);

const totalTokens = computed(() =>
  tokenSummary.value.reduce((s, t) => s + t.total_input + t.total_output, 0),
);

function formatNum(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

function formatDate(s: string | number | null | undefined) {
  if (!s) return '—';
  const v = typeof s === 'number' ? new Date(s) : new Date(String(s).includes('T') ? s : s + 'Z');
  return v.toLocaleString();
}

async function loadDetail() {
  loading.value = true;
  error.value = null;
  try {
    const d = await api.swarm.runs.get(runId);
    run.value = d.run;
    agents.value = d.agents;
    tokenSummary.value = d.tokenSummary;
    eventCount.value = d.eventCount;
    blackboardKeyCount.value = d.blackboardKeyCount;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

async function loadBlackboard() {
  bbLoading.value = true;
  try {
    const d = await api.swarm.runs.blackboard(runId);
    blackboardEntries.value = d.entries;
  } catch { /* ignore */ } finally {
    bbLoading.value = false;
  }
}

function startReplay() {
  if (replayEvtSource) { replayEvtSource.close(); replayEvtSource = null; }
  replayEvents.value = [];
  replayDone.value = false;
  replaying.value = true;

  const url = api.swarm.runs.replayUrl(runId, replaySpeed.value);
  replayEvtSource = new EventSource(url);

  const push = (type: string, rawData: string) => {
    let d: Record<string, unknown> = {};
    try { d = JSON.parse(rawData); } catch { d = { raw: rawData }; }
    replayEvents.value.push({ type, ...d });
    if (replayEl.value) {
      replayEl.value.scrollTop = replayEl.value.scrollHeight;
    }
  };

  replayEvtSource.onmessage = (e) => push('message', e.data);

  const eventNames = [
    'swarm:start', 'swarm:end', 'coordinator:start', 'coordinator:text',
    'coordinator:tool_call', 'coordinator:tool_result', 'coordinator:terminate',
    'coordinator:error', 'coordinator:end', 'subagent:spawn', 'subagent:complete',
    'blackboard:write', 'bus:message', 'progress', 'tokens', 'error',
    'topology:phase_change', 'replay_end',
  ];

  for (const n of eventNames) {
    replayEvtSource.addEventListener(n, (e: MessageEvent) => push(n, e.data));
  }

  replayEvtSource.addEventListener('replay_end', () => {
    replaying.value = false;
    replayDone.value = true;
    replayEvtSource?.close();
    replayEvtSource = null;
  });

  replayEvtSource.onerror = () => {
    replaying.value = false;
    replayEvtSource?.close();
    replayEvtSource = null;
  };
}

function stopReplay() {
  if (replayEvtSource) { replayEvtSource.close(); replayEvtSource = null; }
  replaying.value = false;
}

function eventColor(type: string): string {
  if (type.includes('error')) return 'var(--danger)';
  if (type === 'blackboard:write') return 'var(--success)';
  if (type.startsWith('bus:')) return 'var(--warning)';
  if (type.startsWith('coordinator:') || type.startsWith('subagent:')) return 'var(--accent-2)';
  if (type.includes('tool')) return 'var(--fg-muted)';
  return 'var(--accent)';
}

// ── Pretty rendering helpers ─────────────────────────────────────────────────
const AGENT_PALETTE = [
  '#7dd3fc', '#fda4af', '#a7f3d0', '#fcd34d',
  '#c4b5fd', '#f9a8d4', '#86efac', '#fdba74',
];
function agentColor(id: unknown): string {
  const s = typeof id === 'string' ? id : '';
  if (!s) return 'var(--fg-muted)';
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return AGENT_PALETTE[Math.abs(h) % AGENT_PALETTE.length];
}

function toolIcon(name: unknown): string {
  if (typeof name !== 'string') return '🔧';
  if (name.includes('read_blackboard'))  return '📥';
  if (name.includes('write_blackboard')) return '📝';
  if (name.includes('list_blackboard'))  return '📋';
  if (name.includes('send_to_peer'))     return '✉️';
  if (name.includes('check_inbox'))      return '📬';
  if (name.includes('report_progress'))  return '📈';
  if (name.includes('terminate'))        return '🛑';
  if (name === 'Read')                   return '📖';
  if (name === 'Grep')                   return '🔍';
  if (name === 'Glob')                   return '🗂️';
  if (name === 'Write' || name === 'Edit') return '✏️';
  if (name === 'Bash')                   return '💻';
  if (name === 'WebFetch' || name === 'WebSearch') return '🌐';
  return '🔧';
}

function pretty(value: unknown): string {
  if (typeof value === 'string') {
    // Try to parse as JSON for nicer display.
    try { return JSON.stringify(JSON.parse(value), null, 2); }
    catch { return value; }
  }
  return JSON.stringify(value, null, 2);
}

function shortAgent(id: unknown): string {
  const s = typeof id === 'string' ? id : '';
  return s.split(':')[0] || '?';
}

// Per-event collapse state — keyed by event index in replayEvents.
const expanded = ref<Set<number>>(new Set());
function toggle(i: number) {
  if (expanded.value.has(i)) expanded.value.delete(i);
  else expanded.value.add(i);
  // trigger reactivity for Set mutation
  expanded.value = new Set(expanded.value);
}
function isExpanded(i: number): boolean {
  return expanded.value.has(i);
}

function expandAll() {
  expanded.value = new Set(replayEvents.value.map((_, i) => i));
}
function collapseAll() {
  expanded.value = new Set();
}

onMounted(async () => {
  await loadDetail();
  await loadBlackboard();
});

onUnmounted(() => {
  if (replayEvtSource) { replayEvtSource.close(); }
});
</script>

<template>
  <div class="swarm-replay">
    <header class="srep-header">
      <button class="ghost srep-back" @click="router.push({ name: 'swarm-runs' })">← Zurück</button>
      <div class="srep-title-row">
        <h1>🔁 Replay</h1>
        <code class="srep-run-id">{{ runId }}</code>
        <span
          v-if="run"
          class="srep-status"
          :style="{ color: `var(${SWARM_RUN_STATUS_COLOR[run.status]})` }"
        >{{ SWARM_RUN_STATUS_LABELS[run.status] }}</span>
      </div>
      <p v-if="run" class="srep-goal">{{ run.goal }}</p>
    </header>

    <div v-if="error" class="error-banner">{{ error }}</div>
    <div v-if="loading" class="srep-loading">Lade…</div>

    <div v-else-if="run" class="srep-layout">
      <!-- Left: metadata + blackboard -->
      <aside class="srep-sidebar">
        <!-- Stats -->
        <section class="srep-card">
          <h2 class="srep-card-title">Übersicht</h2>
          <dl class="srep-stats">
            <dt>Agents</dt><dd>{{ agents.length }}</dd>
            <dt>Events</dt><dd>{{ eventCount }}</dd>
            <dt>Token gesamt</dt><dd>{{ formatNum(totalTokens) }}</dd>
            <dt>Blackboard-Keys</dt><dd>{{ blackboardKeyCount }}</dd>
            <dt>Gestartet</dt><dd>{{ formatDate(run.started_at) }}</dd>
            <dt>Beendet</dt><dd>{{ formatDate(run.ended_at) }}</dd>
          </dl>
        </section>

        <!-- Agents -->
        <section class="srep-card">
          <h2 class="srep-card-title">Agents</h2>
          <div class="srep-agent-list">
            <div v-for="a in agents" :key="a.id" class="srep-agent-row">
              <span class="srep-agent-role">{{ a.role }}</span>
              <span class="srep-agent-model">{{ a.model }}</span>
              <span
                class="srep-agent-status"
                :style="{ color: a.status === 'done' ? 'var(--success)' : a.status === 'error' ? 'var(--danger)' : 'var(--accent)' }"
              >{{ a.status }}</span>
            </div>
          </div>
        </section>

        <!-- Token summary -->
        <section v-if="tokenSummary.length > 0" class="srep-card">
          <h2 class="srep-card-title">Token-Verteilung</h2>
          <table class="srep-token-table">
            <thead>
              <tr><th>Agent</th><th>In</th><th>Out</th></tr>
            </thead>
            <tbody>
              <tr v-for="t in tokenSummary" :key="t.agent_id">
                <td class="srep-token-agent">{{ t.agent_id.split(':')[0] }}</td>
                <td class="srep-token-num">{{ formatNum(t.total_input) }}</td>
                <td class="srep-token-num">{{ formatNum(t.total_output) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- Blackboard -->
        <section class="srep-card srep-bb">
          <h2 class="srep-card-title">Blackboard ({{ blackboardEntries.length }})</h2>
          <div v-if="bbLoading" class="srep-empty">Lade…</div>
          <div v-else-if="blackboardEntries.length === 0" class="srep-empty">Leer</div>
          <div v-else class="srep-bb-list">
            <div v-for="e in blackboardEntries" :key="e.key" class="srep-bb-row">
              <span class="srep-bb-key">{{ e.key }}</span>
              <pre class="srep-bb-val">{{ e.value.slice(0, 200) }}{{ e.value.length > 200 ? '…' : '' }}</pre>
            </div>
          </div>
        </section>
      </aside>

      <!-- Right: replay player -->
      <main class="srep-main">
        <section class="srep-card srep-player">
          <div class="srep-player-header">
            <h2 class="srep-card-title">Event-Replay</h2>
            <div class="srep-player-controls">
              <label class="srep-speed-label">
                Geschwindigkeit
                <select v-model.number="replaySpeed" :disabled="replaying" class="srep-speed-select">
                  <option :value="0">Sofort</option>
                  <option :value="0.5">0.5×</option>
                  <option :value="1">1×</option>
                  <option :value="2">2×</option>
                  <option :value="5">5×</option>
                </select>
              </label>
              <button v-if="!replaying" class="primary" @click="startReplay">▶ Abspielen</button>
              <button v-else class="ghost" @click="stopReplay">■ Stop</button>
            </div>
          </div>

          <div v-if="replayEvents.length > 0" class="srep-expand-bar">
            <button class="ghost" @click="expandAll">Alle aufklappen</button>
            <button class="ghost" @click="collapseAll">Alle zuklappen</button>
            <span class="srep-event-count">{{ replayEvents.length }} Events</span>
          </div>
          <div ref="replayEl" class="srep-event-log">
            <div v-if="replayEvents.length === 0" class="srep-empty">
              Klicke „Abspielen", um die Events zu streamen.
            </div>
            <template v-for="(ev, i) in replayEvents" :key="i">
              <!-- swarm:start -->
              <div v-if="ev.type === 'swarm:start'" class="ev ev-banner ev-banner-start">
                <span class="ev-icon">🚀</span>
                <div class="ev-banner-body">
                  <div class="ev-banner-title">Swarm gestartet</div>
                  <code class="ev-runid">{{ ev.runId }}</code>
                  <div v-if="ev.goal" class="ev-banner-goal">{{ ev.goal }}</div>
                </div>
              </div>

              <!-- swarm:end -->
              <div v-else-if="ev.type === 'swarm:end'" class="ev ev-banner ev-banner-end">
                <span class="ev-icon">🏁</span>
                <span class="ev-banner-title">Swarm beendet</span>
                <span v-if="ev.status" class="ev-pill">{{ ev.status }}</span>
              </div>

              <!-- topology:phase_change -->
              <div v-else-if="ev.type === 'topology:phase_change'" class="ev ev-phase">
                <span class="ev-icon">🪜</span>
                <span class="ev-phase-loop">Loop {{ ev.loop }}</span>
                <span class="ev-phase-arrow">→</span>
                <span class="ev-phase-name">{{ ev.phase }}</span>
                <span class="ev-phase-topology">{{ ev.topology }}</span>
              </div>

              <!-- coordinator:start -->
              <div
                v-else-if="ev.type === 'coordinator:start'"
                class="ev ev-coord-start"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <span class="ev-icon">▶</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-role">{{ ev.role }}</span>
                <span class="ev-model">{{ ev.model }}</span>
              </div>

              <!-- coordinator:end -->
              <div
                v-else-if="ev.type === 'coordinator:end'"
                class="ev ev-coord-end"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <span class="ev-icon">■</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-pill" :class="ev.exitCode === 0 ? 'ev-pill-ok' : 'ev-pill-err'">
                  exit {{ ev.exitCode }}
                </span>
                <span class="ev-meta">{{ ev.turnCount }} turn(s)</span>
              </div>

              <!-- coordinator:terminate -->
              <div
                v-else-if="ev.type === 'coordinator:terminate'"
                class="ev ev-terminate"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <span class="ev-icon">⏹</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-meta">terminierte:</span>
                <span class="ev-terminate-reason">{{ ev.reason }}</span>
              </div>

              <!-- coordinator:text -->
              <div
                v-else-if="ev.type === 'coordinator:text'"
                class="ev ev-text"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <div class="ev-text-head">
                  <span class="ev-icon">💬</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                </div>
                <pre class="ev-text-body">{{ ev.text }}</pre>
              </div>

              <!-- coordinator:tool_call -->
              <div
                v-else-if="ev.type === 'coordinator:tool_call'"
                class="ev ev-tool ev-tool-call"
                :class="{ 'ev-expanded': isExpanded(i) }"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <div class="ev-tool-header" @click="toggle(i)">
                  <span class="ev-icon">{{ toolIcon(ev.toolName) }}</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                  <span class="ev-arrow">→</span>
                  <code class="ev-tool-name">{{ ev.toolName }}</code>
                  <span class="ev-collapse">{{ isExpanded(i) ? '▴' : '▾' }}</span>
                </div>
                <pre v-if="isExpanded(i)" class="ev-code">{{ pretty(ev.input) }}</pre>
              </div>

              <!-- coordinator:tool_result -->
              <div
                v-else-if="ev.type === 'coordinator:tool_result'"
                class="ev ev-tool ev-tool-result"
                :class="{ 'ev-expanded': isExpanded(i) }"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <div class="ev-tool-header" @click="toggle(i)">
                  <span class="ev-icon">{{ toolIcon(ev.toolName) }}</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                  <span class="ev-arrow">←</span>
                  <code class="ev-tool-name">{{ ev.toolName }}</code>
                  <span class="ev-collapse">{{ isExpanded(i) ? '▴' : '▾' }}</span>
                </div>
                <pre v-if="isExpanded(i)" class="ev-code">{{ pretty(ev.output) }}</pre>
              </div>

              <!-- blackboard:write -->
              <div
                v-else-if="ev.type === 'blackboard:write'"
                class="ev ev-bb"
                :class="{ 'ev-expanded': isExpanded(i) }"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <div class="ev-tool-header" @click="toggle(i)">
                  <span class="ev-icon">📋</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                  <span class="ev-meta">schreibt</span>
                  <code class="ev-bb-key-inline">{{ ev.key }}</code>
                  <span class="ev-collapse">{{ isExpanded(i) ? '▴' : '▾' }}</span>
                </div>
                <pre v-if="isExpanded(i)" class="ev-code">{{ pretty(ev.value) }}</pre>
              </div>

              <!-- bus:message -->
              <div
                v-else-if="ev.type === 'bus:message'"
                class="ev ev-bus"
                :class="{ 'ev-expanded': isExpanded(i) }"
              >
                <div class="ev-tool-header" @click="toggle(i)">
                  <span class="ev-icon">✉️</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.fromAgent) }">{{ shortAgent(ev.fromAgent) }}</span>
                  <span class="ev-arrow">→</span>
                  <span class="ev-agent" :style="{ color: agentColor(ev.toAgent) }">{{ shortAgent(ev.toAgent) }}</span>
                  <code v-if="ev.kind" class="ev-tool-name">{{ ev.kind }}</code>
                  <span class="ev-collapse">{{ isExpanded(i) ? '▴' : '▾' }}</span>
                </div>
                <pre v-if="isExpanded(i)" class="ev-code">{{ pretty(ev.payload) }}</pre>
              </div>

              <!-- subagent:spawn / complete -->
              <div
                v-else-if="ev.type === 'subagent:spawn' || ev.type === 'subagent:complete'"
                class="ev ev-subagent"
              >
                <span class="ev-icon">{{ ev.type === 'subagent:spawn' ? '🌱' : '✅' }}</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-meta">{{ ev.type === 'subagent:spawn' ? 'spawned' : 'completed' }}</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.childId) }">{{ shortAgent(ev.childId) }}</span>
              </div>

              <!-- tokens -->
              <div
                v-else-if="ev.type === 'tokens'"
                class="ev ev-tokens"
                :style="{ borderLeftColor: agentColor(ev.agentId) }"
              >
                <span class="ev-icon">🪙</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-token-pill ev-token-in">{{ formatNum(Number(ev.inputTokens) || 0) }} in</span>
                <span class="ev-token-pill ev-token-out">{{ formatNum(Number(ev.outputTokens) || 0) }} out</span>
                <span v-if="ev.cacheRead" class="ev-meta">
                  cache {{ formatNum(Number(ev.cacheRead) || 0) }} read · {{ formatNum(Number(ev.cacheWrite) || 0) }} write
                </span>
              </div>

              <!-- progress -->
              <div v-else-if="ev.type === 'progress'" class="ev ev-progress">
                <span class="ev-icon">📈</span>
                <span class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span class="ev-meta">{{ ev.message ?? ev.progress ?? '' }}</span>
              </div>

              <!-- error / coordinator:error -->
              <div
                v-else-if="ev.type === 'error' || ev.type === 'coordinator:error'"
                class="ev ev-error"
              >
                <span class="ev-icon">⚠</span>
                <span v-if="ev.agentId" class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <span>{{ ev.message ?? ev.error ?? '(no message)' }}</span>
              </div>

              <!-- fallback for any unknown event type -->
              <div v-else class="ev ev-fallback" @click="toggle(i)">
                <span class="ev-type-label">{{ ev.type }}</span>
                <span v-if="ev.agentId" class="ev-agent" :style="{ color: agentColor(ev.agentId) }">{{ shortAgent(ev.agentId) }}</span>
                <pre v-if="isExpanded(i)" class="ev-code">{{ pretty(ev) }}</pre>
              </div>
            </template>
            <div v-if="replaying" class="srep-event-running">
              <span class="srep-dot" /><span class="srep-dot" /><span class="srep-dot" />
            </div>
            <div v-if="replayDone" class="srep-done">
              ✓ Replay abgeschlossen ({{ replayEvents.length }} Events)
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>
</template>

<style scoped>
.swarm-replay {
  max-width: 100%;
  padding: 0.75rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.srep-header {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.srep-back {
  align-self: flex-start;
  font-size: 0.82rem;
  padding: 0.1rem 0.4rem;
}

.srep-title-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.srep-title-row h1 { margin: 0; font-size: 1.2rem; }

.srep-run-id {
  font-family: var(--font-mono);
  font-size: 0.78rem;
  color: var(--fg-muted);
}

.srep-status { font-size: 0.85rem; font-weight: 600; }

.srep-goal {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.88rem;
}

.srep-loading {
  color: var(--fg-muted);
  font-style: italic;
  padding: 1rem 0;
}

.srep-layout {
  display: grid;
  grid-template-columns: 20rem 1fr;
  gap: 0.75rem;
  align-items: start;
}

.srep-sidebar {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.srep-card {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev);
  padding: 0.75rem;
}

.srep-card-title {
  margin: 0 0 0.5rem;
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--fg-muted);
}

.srep-stats {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.2rem 0.75rem;
  font-size: 0.85rem;
  margin: 0;
}

.srep-stats dt { color: var(--fg-muted); }
.srep-stats dd { margin: 0; font-family: var(--font-mono); font-size: 0.82rem; }

.srep-agent-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.srep-agent-row {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  font-size: 0.83rem;
}

.srep-agent-role { flex: 1; font-weight: 500; }
.srep-agent-model { font-size: 0.72rem; color: var(--fg-muted); font-family: var(--font-mono); }
.srep-agent-status { font-size: 0.78rem; font-weight: 600; }

.srep-token-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8rem;
}

.srep-token-table th {
  text-align: left;
  font-size: 0.7rem;
  text-transform: uppercase;
  color: var(--fg-muted);
  padding: 0.2rem 0.3rem;
  border-bottom: 1px solid var(--border);
}

.srep-token-table td {
  padding: 0.2rem 0.3rem;
}

.srep-token-agent {
  max-width: 7rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.srep-token-num {
  font-family: var(--font-mono);
  text-align: right;
}

.srep-bb {
  max-height: 20rem;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.srep-bb-list {
  overflow-y: auto;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.srep-bb-row {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.srep-bb-key {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  color: var(--accent);
  font-weight: 600;
}

.srep-bb-val {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 0.72rem;
  color: var(--fg-muted);
  white-space: pre-wrap;
  word-break: break-all;
}

.srep-empty {
  color: var(--fg-muted);
  font-size: 0.85rem;
  font-style: italic;
}

.srep-main {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.srep-player {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.srep-player-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.6rem;
}

.srep-player-controls {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.srep-speed-label {
  font-size: 0.78rem;
  color: var(--fg-muted);
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.srep-speed-select {
  padding: 0.2rem 0.4rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-input);
  color: var(--fg);
  font-size: 0.82rem;
}

.srep-event-log {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.5rem;
  min-height: 12rem;
  max-height: calc(100vh - 16rem);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  font-size: 0.82rem;
}

.srep-expand-bar {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 0.2rem;
}
.srep-expand-bar button { padding: 0.15rem 0.5rem; font-size: 0.78rem; }
.srep-event-count {
  margin-left: auto;
  font-size: 0.75rem;
  color: var(--fg-muted);
}

/* ─── Event cards ───────────────────────────────────────────────── */

.ev {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  align-items: center;
  padding: 0.4rem 0.6rem;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  border-left-width: 3px;
  background: var(--bg-elev);
  line-height: 1.35;
}

.ev-icon {
  font-size: 0.95rem;
  flex-shrink: 0;
}

.ev-agent {
  font-family: var(--font-mono);
  font-size: 0.78rem;
  font-weight: 600;
}

.ev-meta {
  color: var(--fg-muted);
  font-size: 0.78rem;
}

.ev-arrow {
  color: var(--fg-muted);
  font-weight: 600;
}

.ev-pill {
  display: inline-block;
  padding: 0.05rem 0.45rem;
  border-radius: 999px;
  background: var(--bg-card);
  border: 1px solid var(--border);
  font-size: 0.72rem;
  font-family: var(--font-mono);
}
.ev-pill-ok  { color: var(--success); border-color: var(--success); }
.ev-pill-err { color: var(--danger);  border-color: var(--danger);  }

/* Banner: swarm:start / end */
.ev-banner {
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elev));
  border-color: var(--accent);
  align-items: flex-start;
}
.ev-banner-end {
  background: color-mix(in srgb, var(--success) 12%, var(--bg-elev));
  border-color: var(--success);
  align-items: center;
}
.ev-banner-body {
  display: flex; flex-direction: column; gap: 0.2rem; flex: 1; min-width: 0;
}
.ev-banner-title {
  font-weight: 600;
  font-size: 0.88rem;
}
.ev-runid {
  font-family: var(--font-mono);
  font-size: 0.72rem;
  color: var(--fg-muted);
}
.ev-banner-goal {
  font-size: 0.8rem;
  color: var(--fg);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Phase change */
.ev-phase {
  background: color-mix(in srgb, var(--accent-2) 10%, var(--bg-elev));
  border-color: var(--accent-2);
  border-left-color: var(--accent-2);
  font-size: 0.82rem;
}
.ev-phase-loop {
  font-weight: 600;
  color: var(--accent-2);
}
.ev-phase-arrow { color: var(--fg-muted); }
.ev-phase-name {
  font-family: var(--font-mono);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-size: 0.78rem;
}
.ev-phase-topology {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 0.72rem;
  color: var(--fg-muted);
}

/* Coordinator lifecycle */
.ev-coord-start, .ev-coord-end {
  border-left-style: solid;
}
.ev-role {
  font-size: 0.8rem;
  font-weight: 500;
}
.ev-model {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 0.7rem;
  color: var(--fg-muted);
}

/* Terminate */
.ev-terminate {
  background: color-mix(in srgb, var(--warning) 8%, var(--bg-elev));
}
.ev-terminate-reason {
  font-size: 0.78rem;
  color: var(--fg);
  flex: 1;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Text bubble */
.ev-text {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.3rem;
}
.ev-text-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.ev-text-body {
  margin: 0;
  padding: 0.5rem 0.6rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 32rem;
  overflow-y: auto;
}

/* Tool calls + results + blackboard */
.ev-tool, .ev-bb, .ev-bus, .ev-fallback {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.3rem;
  cursor: pointer;
}
.ev-tool-header {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}
.ev-tool-name {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  background: var(--bg);
  padding: 0.05rem 0.4rem;
  border-radius: 3px;
  border: 1px solid var(--border);
}
.ev-bb-key-inline {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  color: var(--accent);
  font-weight: 600;
}
.ev-collapse {
  margin-left: auto;
  color: var(--fg-muted);
  font-size: 0.78rem;
  user-select: none;
}
.ev-code {
  margin: 0;
  padding: 0.5rem 0.6rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-family: var(--font-mono);
  font-size: 0.7rem;
  line-height: 1.4;
  color: var(--fg);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 28rem;
  overflow-y: auto;
}
.ev-tool-result.ev-expanded .ev-code {
  background: color-mix(in srgb, var(--success) 5%, var(--bg));
}
.ev-bb.ev-expanded .ev-code {
  background: color-mix(in srgb, var(--accent) 4%, var(--bg));
}

/* Subagent */
.ev-subagent {
  background: color-mix(in srgb, var(--accent-2) 6%, var(--bg-elev));
  border-left-color: var(--accent-2);
}

/* Tokens */
.ev-tokens {
  border-left-color: var(--accent);
  font-size: 0.78rem;
}
.ev-token-pill {
  font-family: var(--font-mono);
  font-size: 0.72rem;
  padding: 0.05rem 0.4rem;
  border-radius: 3px;
}
.ev-token-in  { background: color-mix(in srgb, var(--accent)  18%, transparent); }
.ev-token-out { background: color-mix(in srgb, var(--accent-2) 18%, transparent); }

/* Progress */
.ev-progress {
  border-left-color: var(--accent-2);
  font-size: 0.8rem;
}

/* Error */
.ev-error {
  background: color-mix(in srgb, var(--danger) 12%, var(--bg-elev));
  border-color: var(--danger);
  border-left-color: var(--danger);
  color: var(--danger);
  font-size: 0.82rem;
}

/* Fallback */
.ev-fallback {
  border-left-color: var(--fg-muted);
  font-size: 0.78rem;
}
.ev-type-label {
  font-family: var(--font-mono);
  color: var(--fg-muted);
}

.srep-event-running {
  display: flex;
  gap: 0.25rem;
  padding: 0.3rem 0;
}

.srep-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  animation: blink 1.2s infinite;
  display: inline-block;
}
.srep-dot:nth-child(2) { animation-delay: 0.2s; }
.srep-dot:nth-child(3) { animation-delay: 0.4s; }

@keyframes blink {
  0%, 80%, 100% { opacity: 0.3; }
  40% { opacity: 1; }
}

.srep-done {
  color: var(--success);
  font-weight: 600;
  padding: 0.3rem 0;
}

.error-banner {
  background: color-mix(in srgb, var(--danger) 15%, var(--bg-elev));
  border: 1px solid var(--danger);
  border-radius: var(--radius);
  padding: 0.5rem 0.75rem;
  color: var(--danger);
  font-size: 0.85rem;
}
</style>

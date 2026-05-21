<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import {
  TRIGGER_TYPE_LABELS,
  PENDING_PHASE_LABELS,
  type AgentRunSummary,
  type PendingEventPhase,
} from '../types';

const router = useRouter();

const runs = ref<AgentRunSummary[]>([]);
const total = ref(0);
const loading = ref(false);
const error = ref<string | null>(null);

async function load() {
  loading.value = true;
  error.value = null;
  try {
    const data = await api.agentRuns.list({ limit: 100 });
    runs.value = data.runs;
    total.value = data.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function formatDate(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString();
}

function severityColor(severity: string | undefined): string {
  switch (severity) {
    case 'critical': return '#c0392b';
    case 'high':     return '#e67e22';
    case 'medium':   return '#f39c12';
    case 'low':      return '#7f8c8d';
    default:         return 'var(--color-text-muted, #999)';
  }
}

function phaseTone(phase: PendingEventPhase | undefined): string {
  if (!phase) return '';
  if (phase === 'done') return 'phase-done';
  if (phase === 'error' || phase === 'dead') return 'phase-error';
  if (phase === 'running' || phase === 'classifying' || phase === 'dispatching' || phase === 'finalizing') return 'phase-active';
  return '';
}

function openReplay(runId: string) {
  router.push({ name: 'swarm-replay', params: { id: runId } });
}
</script>

<template>
  <div class="agent-runs">
    <header class="ar-header">
      <h1>🤖 Agent-Läufe</h1>
      <div class="ar-header-actions">
        <button class="ghost" @click="load">⟳ Neu laden</button>
        <button class="primary" @click="router.push('/settings/triggers')">⚙ Auslöser verwalten</button>
      </div>
    </header>

    <div v-if="error" class="error-banner">{{ error }}</div>

    <div v-if="loading && runs.length === 0" class="ar-empty">Lade…</div>
    <div v-else-if="runs.length === 0" class="ar-empty">
      Noch keine autonomen Läufe. Lege unter "Auslöser" eine Subscription an und schicke ein Test-Event.
    </div>
    <table v-else class="ar-table">
      <thead>
        <tr>
          <th>Wann</th>
          <th>Auslöser</th>
          <th>Kategorie</th>
          <th>Schwere</th>
          <th>Topologie</th>
          <th>Phase</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in runs" :key="r.id" class="ar-row" @click="openReplay(r.id)">
          <td>{{ formatDate(r.started_at) }}</td>
          <td>
            <span class="ar-badge">{{ r.trigger_type ? TRIGGER_TYPE_LABELS[r.trigger_type] : '—' }}</span>
          </td>
          <td>{{ r.classification?.category ?? '—' }}</td>
          <td :style="{ color: severityColor(r.classification?.severity) }">
            {{ r.classification?.severity ?? '—' }}
          </td>
          <td>{{ r.topology ?? '—' }}</td>
          <td>
            <span class="ar-phase" :class="phaseTone(r.phase)">
              {{ r.phase ? PENDING_PHASE_LABELS[r.phase] : '—' }}
            </span>
          </td>
          <td>{{ r.status }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.agent-runs {
  padding: 1.5rem;
  max-width: 1400px;
  margin: 0 auto;
}
.ar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 1rem;
}
.ar-header h1 { margin: 0; font-size: 1.5rem; }
.ar-header-actions { display: flex; gap: 0.5rem; }
.ar-empty {
  padding: 2rem;
  text-align: center;
  color: var(--color-text-muted, #999);
  background: var(--color-surface, #f5f5f5);
  border-radius: 4px;
}
.ar-table {
  width: 100%;
  border-collapse: collapse;
  background: var(--color-surface, #fff);
  border: 1px solid var(--color-border, #ddd);
  border-radius: 4px;
  overflow: hidden;
}
.ar-table th, .ar-table td {
  padding: 0.5rem 0.75rem;
  text-align: left;
  border-bottom: 1px solid var(--color-border, #eee);
}
.ar-table th {
  background: var(--color-surface-alt, #fafafa);
  font-weight: 600;
  font-size: 0.85rem;
}
.ar-row { cursor: pointer; }
.ar-row:hover { background: var(--color-surface-hover, #f9f9f9); }
.ar-badge {
  display: inline-block;
  padding: 0.1rem 0.5rem;
  background: var(--color-surface-alt, #eee);
  border-radius: 3px;
  font-size: 0.8rem;
}
.ar-phase {
  display: inline-block;
  padding: 0.1rem 0.5rem;
  border-radius: 3px;
  font-size: 0.85rem;
  background: var(--color-surface-alt, #f0f0f0);
}
.phase-active { background: #fff3cd; color: #856404; }
.phase-done   { background: #d4edda; color: #155724; }
.phase-error  { background: #f8d7da; color: #721c24; }
.error-banner {
  padding: 0.75rem;
  background: #f8d7da;
  color: #721c24;
  border-radius: 4px;
  margin-bottom: 1rem;
}
</style>

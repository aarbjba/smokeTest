<script setup lang="ts">
/**
 * Live SSE event ticker. Subscribes to composer.runEvents (already
 * captured by the store via subscribeToRun) and renders the last
 * N rows with auto-scroll, color-coding, and a pause/filter toolbar.
 */
import { ref, computed, watch, nextTick } from 'vue';
import { useComposerStore } from '../../stores/composer';

const composer = useComposerStore();
const paused   = ref(false);
const filter   = ref<Record<string, boolean>>({});
const scrollEl = ref<HTMLElement | null>(null);

const KNOWN_TYPES = [
  'coordinator:start', 'coordinator:end', 'coordinator:error',
  'blackboard:write', 'bus:message', 'topology:phase_change',
  'progress', 'tokens:update', 'swarm:start', 'swarm:done', 'swarm:error',
];

function classFor(type: string): string {
  return 'event-row ev-' + type.replace(/[:_]/g, '-');
}

const visible = computed(() => {
  const all = composer.runEvents.slice(-200);
  if (Object.values(filter.value).every(v => !v)) return all; // no filter
  return all.filter(e => filter.value[e.type] ?? true);
});

watch(visible, async () => {
  if (paused.value) return;
  await nextTick();
  if (scrollEl.value) scrollEl.value.scrollTop = scrollEl.value.scrollHeight;
});

function toggleFilter(t: string) { filter.value[t] = !filter.value[t]; }

function relativeTime(ts: number | undefined): string {
  if (!ts) return '';
  const delta = Math.max(0, Date.now() - ts);
  if (delta < 1000) return 'jetzt';
  if (delta < 60_000) return `${Math.floor(delta / 1000)}s`;
  return `${Math.floor(delta / 60_000)}m`;
}

function payloadPreview(p: unknown): string {
  if (p == null) return '';
  if (typeof p === 'string') return p.slice(0, 80);
  try {
    const s = JSON.stringify(p);
    return s.length > 80 ? s.slice(0, 80) + '…' : s;
  } catch { return ''; }
}
</script>

<template>
  <div style="display: flex; flex-direction: column; height: 100%;">
    <header style="display: flex; gap: 0.5rem; align-items: center; padding-bottom: 0.5rem;">
      <strong style="flex: 1;">Live-Events</strong>
      <span class="status-badge" :class="composer.runStatus.status">{{ composer.runStatus.status }}</span>
      <span style="font-size: 0.7rem; color: var(--muted, #888);">{{ composer.runEvents.length }} events</span>
      <button @click="paused = !paused" :title="paused ? 'Fortsetzen' : 'Pause'">
        {{ paused ? '▶' : '⏸' }}
      </button>
      <button v-if="composer.runStatus.runId && composer.runStatus.status === 'running'"
              @click="composer.stopRun"
              style="background: #b34b4b; color: white;">Stop</button>
    </header>

    <div style="display: flex; flex-wrap: wrap; gap: 0.25rem; margin-bottom: 0.5rem; font-size: 0.7rem;">
      <button
        v-for="t in KNOWN_TYPES" :key="t"
        :class="{ active: filter[t] !== false }"
        @click="toggleFilter(t)"
      >{{ t }}</button>
    </div>

    <div ref="scrollEl" style="flex: 1; overflow: auto;">
      <div v-if="visible.length === 0" style="color: var(--muted, #888); font-style: italic; padding: 1rem;">
        Kein Run aktiv — drücke "Ausführen".
      </div>
      <div class="event-ticker">
        <div v-for="(e, i) in visible" :key="i" :class="classFor(e.type)">
          <span class="ev-time">{{ relativeTime(e.created_at) }}</span>
          <span class="ev-agent">{{ e.agent_id ?? '—' }}</span>
          <span class="ev-type">{{ e.type }}</span>
          <span class="ev-payload" :title="JSON.stringify(e.payload)">{{ payloadPreview(e.payload) }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
button {
  padding: 0.15rem 0.4rem;
  border-radius: 4px;
  border: 1px solid var(--border, #333);
  background: var(--btn-bg, #1f232c);
  color: var(--muted, #aaa);
  cursor: pointer;
  font-size: inherit;
}
button.active { background: var(--accent, #00bcd4); color: #0a0c10; border-color: transparent; }
button:hover  { background: var(--btn-hover, #2a2f3a); }
</style>

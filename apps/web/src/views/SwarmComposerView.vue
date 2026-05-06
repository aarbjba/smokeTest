<script setup lang="ts">
/**
 * Swarm Composer — 3-pane layout: Preset-Browser | Tree-Editor | Preview+Ticker.
 */
import { ref, onMounted, computed, onBeforeUnmount } from 'vue';
import { useRoute } from 'vue-router';
import { useComposerStore } from '../stores/composer';
import { TOPOLOGY_LABELS, ALL_TOPOLOGIES, type SwarmTopology } from '../types/swarm-composer';
import PresetBrowser from '../components/SwarmComposer/PresetBrowser.vue';
import SwarmTreeNode from '../components/SwarmComposer/SwarmTreeNode.vue';
import LiveJsonPreview from '../components/SwarmComposer/LiveJsonPreview.vue';
import LiveEventTicker from '../components/SwarmComposer/LiveEventTicker.vue';
import SaveAsPresetModal from '../components/SwarmComposer/SaveAsPresetModal.vue';
import NewSwarmModal from '../components/SwarmComposer/NewSwarmModal.vue';

const route    = useRoute();
const composer = useComposerStore();
const showSaveModal = ref(false);
const showNewModal  = ref(false);
const rightTab  = ref<'json' | 'events'>('json');
const validating = ref(false);
const running    = ref(false);
const runError   = ref<string | null>(null);

onMounted(async () => {
  const presetId = route.params.presetId as string | undefined;
  if (presetId) {
    try { await composer.loadFromPreset(presetId); }
    catch (e) { console.error('preset load failed', e); }
  }
  window.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

function onKey(ev: KeyboardEvent) {
  // Ctrl+Z / Ctrl+Shift+Z for undo/redo, but not when focus is in an input.
  const target = ev.target as HTMLElement;
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'z' && !ev.shiftKey) {
    ev.preventDefault();
    composer.undo();
  } else if ((ev.ctrlKey || ev.metaKey) && ((ev.shiftKey && ev.key === 'Z') || ev.key === 'y')) {
    ev.preventDefault();
    composer.redo();
  }
}

async function validate() {
  validating.value = true;
  try { await composer.validate(); }
  finally { validating.value = false; }
}

async function run() {
  running.value  = true;
  runError.value = null;
  rightTab.value = 'events';
  try { await composer.runSwarm(); }
  catch (e) {
    runError.value = e instanceof Error ? e.message : String(e);
    // Auto-dismiss after 8 s so it doesn't stay forever.
    setTimeout(() => { runError.value = null; }, 8000);
  }
  finally { running.value = false; }
}

function handleCreate(topo: SwarmTopology, goal: string) {
  composer.loadEmpty(topo, goal);
  showNewModal.value = false;
}

const validationLabel = computed(() => {
  if (!composer.validation) return '—';
  if (composer.validation.ok) return '✓ Valid';
  return '✗ ' + (composer.validation.errors?.length ?? 0) + ' Fehler';
});

function addAgentToRoot() {
  if (!composer.tree) return;
  composer.addAgent([]);
}
function addSubswarmToRoot(topology: SwarmTopology) {
  if (!composer.tree) return;
  composer.addSubSwarm([], topology);
}

function changeRootTopology(topology: SwarmTopology) {
  composer.setTopology([], topology);
}

function setRootGoal(value: string) {
  composer.setGoal(value);
}
</script>


<template>
  <div class="composer-shell">
    <!-- LEFT: Preset Browser -->
    <aside class="composer-pane">
      <PresetBrowser />
    </aside>

    <!-- CENTER: Tree Editor -->
    <main class="composer-pane">
      <div class="composer-toolbar">
        <button @click="showNewModal = true">+ Leer</button>
        <button @click="validate" :disabled="!composer.tree || validating">
          {{ validating ? 'Validiere…' : 'Validieren' }}
        </button>
        <button @click="showSaveModal = true" :disabled="!composer.tree">
          Als Vorlage…
        </button>
        <button class="primary" @click="run" :disabled="!composer.tree || running || composer.runStatus.status === 'running'">
          {{ running ? 'Startet…' : '▶ Ausführen' }}
        </button>
        <button v-if="composer.runStatus.status === 'running'" class="danger" @click="composer.stopRun">⏹ Abbrechen</button>
        <button @click="composer.undo" :disabled="!composer.canUndo" title="Strg+Z">↶</button>
        <button @click="composer.redo" :disabled="!composer.canRedo" title="Strg+Shift+Z">↷</button>

        <span class="composer-stats">
          <span class="badge" :class="composer.validation?.ok === true ? 'valid' : composer.validation?.ok === false ? 'invalid' : ''">
            {{ validationLabel }}
          </span>
          <span class="badge">Tiefe {{ composer.treeStats.depth }} / {{ composer.treeStats.nodeCount }} Knoten</span>
          <span class="badge" v-if="composer.totalTokens > 0">{{ composer.totalTokens.toLocaleString() }} Tokens</span>
        </span>
      </div>

      <div v-if="runError" class="run-error-banner">
        <span>⚠ Run fehlgeschlagen: {{ runError }}</span>
        <button @click="runError = null" class="run-error-close" title="Schließen">✕</button>
      </div>

      <div v-if="!composer.tree" class="composer-empty">
        <p>Kein Tree geladen.</p>
        <p>Wähle links eine <strong>Vorlage</strong> oder klicke <strong>+ Leer</strong>.</p>
      </div>

      <div v-else>
        <div class="root-config">
          <div class="root-config-row">
            <strong class="root-config-label">Root-Topologie:</strong>
            <select :value="composer.tree.topology" @change="(e) => changeRootTopology((e.target as HTMLSelectElement).value as SwarmTopology)">
              <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
            </select>
            <button @click="addAgentToRoot" class="root-add-btn">+ Agent</button>
            <select
              @change="(e) => { addSubswarmToRoot((e.target as HTMLSelectElement).value as SwarmTopology); (e.target as HTMLSelectElement).value = ''; }"
              class="root-sub-select"
            >
              <option value="">+ Sub-Swarm…</option>
              <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
            </select>
          </div>
          <label class="root-goal-label">Goal:</label>
          <textarea
            class="root-goal-input"
            :value="composer.tree.goal"
            @input="setRootGoal(($event.target as HTMLTextAreaElement).value)"
          />
        </div>

        <SwarmTreeNode
          v-for="coord in composer.tree.coordinators"
          :key="coord.id"
          :node="coord"
          :parent-path="[]"
          :depth="0"
          :parent-topology="composer.tree.topology"
        />
      </div>
    </main>

    <!-- RIGHT: Preview / Events -->
    <aside class="composer-pane">
      <div style="display: flex; gap: 0.25rem; margin-bottom: 0.5rem;">
        <button @click="rightTab = 'json'"   :class="{ active: rightTab === 'json' }"   style="flex: 1;">JSON</button>
        <button @click="rightTab = 'events'" :class="{ active: rightTab === 'events' }" style="flex: 1;">Events</button>
      </div>
      <LiveJsonPreview v-if="rightTab === 'json'" />
      <LiveEventTicker v-else />
    </aside>

    <SaveAsPresetModal :open="showSaveModal" @close="showSaveModal = false" @saved="(_id) => { showSaveModal = false; }" />
    <NewSwarmModal :open="showNewModal" @close="showNewModal = false" @create="handleCreate" />
  </div>
</template>

<style scoped>
button {
  padding: 0.3rem 0.6rem;
  border-radius: var(--radius, 4px);
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--fg);
  cursor: pointer;
  font-family: var(--font-body);
  font-size: 0.85rem;
}
button.active {
  background: var(--accent);
  color: var(--bg);
  border-color: transparent;
}
button:hover:not(:disabled) { background: var(--bg-elev); }
button:disabled { opacity: 0.5; cursor: not-allowed; }

select {
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: 0.3rem 0.5rem;
  border-radius: var(--radius, 4px);
  font-family: var(--font-body);
  font-size: 0.85rem;
}

/* Root-config block */
.root-config {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius, 8px);
  padding: 0.75rem;
  margin-bottom: 1rem;
}
.root-config-row {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-bottom: 0.5rem;
}
.root-config-label {
  color: var(--fg);
  font-size: 0.85rem;
}
.root-add-btn { margin-left: auto; }
.root-sub-select { font-size: 0.8rem; }

.root-goal-label {
  display: block;
  font-size: 0.75rem;
  color: var(--fg-muted);
  margin-bottom: 0.25rem;
}
.root-goal-input {
  width: 100%;
  min-height: 4em;
  padding: 0.4rem;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius, 4px);
  font-family: var(--font-body);
  font-size: 0.875rem;
  box-sizing: border-box;
  resize: vertical;
}
.root-goal-input:focus {
  outline: none;
  border-color: var(--accent);
}

/* Run-error inline banner */
.run-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  background: color-mix(in srgb, var(--danger) 15%, var(--bg-elev));
  border: 1px solid var(--danger);
  border-radius: var(--radius, 4px);
  padding: 0.4rem 0.75rem;
  font-size: 0.83rem;
  color: var(--danger);
  margin-bottom: 0.5rem;
}
.run-error-close {
  background: transparent;
  border: none;
  color: var(--danger);
  font-size: 1rem;
  line-height: 1;
  padding: 0.1rem 0.3rem;
  cursor: pointer;
  flex-shrink: 0;
}
.run-error-close:hover { opacity: 0.7; }
</style>

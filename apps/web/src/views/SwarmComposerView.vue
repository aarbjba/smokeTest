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

const route    = useRoute();
const composer = useComposerStore();
const showSaveModal = ref(false);
const rightTab = ref<'json' | 'events'>('json');
const validating = ref(false);
const running    = ref(false);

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
  running.value = true;
  rightTab.value = 'events';
  try { await composer.runSwarm(); }
  catch (e) { alert('Run failed: ' + (e instanceof Error ? e.message : String(e))); }
  finally { running.value = false; }
}

function startEmpty() {
  const topo = prompt(`Topologie für neuen Tree:\nMögliche Werte: ${ALL_TOPOLOGIES.join(', ')}`, 'sequential') as SwarmTopology | null;
  if (!topo) return;
  if (!ALL_TOPOLOGIES.includes(topo)) { alert('Unbekannte Topologie'); return; }
  const goal = prompt('Goal:', 'Insert your goal here.') ?? '';
  composer.loadEmpty(topo, goal);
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
        <button @click="startEmpty">+ Leer</button>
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

      <div v-if="!composer.tree" class="composer-empty">
        <p>Kein Tree geladen.</p>
        <p>Wähle links eine <strong>Vorlage</strong> oder klicke <strong>+ Leer</strong>.</p>
      </div>

      <div v-else>
        <div class="root-config" style="background: #14171c; border-radius: 8px; padding: 0.75rem; margin-bottom: 1rem;">
          <div style="display: flex; gap: 0.5rem; align-items: center; margin-bottom: 0.5rem;">
            <strong>Root-Topologie:</strong>
            <select :value="composer.tree.topology" @change="(e) => changeRootTopology((e.target as HTMLSelectElement).value as SwarmTopology)">
              <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
            </select>
            <button @click="addAgentToRoot" style="margin-left: auto;">+ Agent</button>
            <select
              @change="(e) => { addSubswarmToRoot((e.target as HTMLSelectElement).value as SwarmTopology); (e.target as HTMLSelectElement).value = ''; }"
              style="font-size: 0.8rem;"
            >
              <option value="">+ Sub-Swarm…</option>
              <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
            </select>
          </div>
          <label style="display: block; font-size: 0.75rem; color: var(--muted, #aaa);">Goal:</label>
          <textarea
            :value="composer.tree.goal"
            @input="setRootGoal(($event.target as HTMLTextAreaElement).value)"
            style="width: 100%; min-height: 4em; padding: 0.4rem; background: #0d0f13; color: var(--text, #e0e0e0); border: 1px solid var(--border, #333); border-radius: 4px; font-family: inherit; box-sizing: border-box;"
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
  </div>
</template>

<style scoped>
button.active {
  background: var(--accent, #00bcd4);
  color: #0a0c10;
  border-color: transparent;
}
button {
  padding: 0.3rem 0.6rem;
  border-radius: 4px;
  border: 1px solid var(--border, #333);
  background: var(--btn-bg, #1f232c);
  color: var(--text, #e0e0e0);
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--btn-hover, #2a2f3a); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
select { background: #0d0f13; color: var(--text, #e0e0e0); border: 1px solid var(--border, #333); padding: 0.3rem 0.5rem; border-radius: 4px; }
</style>

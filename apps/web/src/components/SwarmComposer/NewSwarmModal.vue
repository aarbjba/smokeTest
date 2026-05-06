<script setup lang="ts">
/**
 * NewSwarmModal — ersetzt prompt() + alert() beim Anlegen eines leeren Swarms.
 * Zeigt eine visuelle Topologie-Auswahl (Cards-Grid) + Goal-Eingabe.
 */
import { ref, watch } from 'vue';
import {
  ALL_TOPOLOGIES,
  TOPOLOGY_LABELS,
  TOPOLOGY_COLORS,
  TOPOLOGY_DESCRIPTIONS,
  type SwarmTopology,
} from '../../types/swarm-composer';

const props = defineProps<{ open: boolean }>();
const emit  = defineEmits<{
  (e: 'close'): void;
  (e: 'create', topo: SwarmTopology, goal: string): void;
}>();

const selectedTopo = ref<SwarmTopology>('sequential');
const goal         = ref('');

watch(() => props.open, (open) => {
  if (open) {
    selectedTopo.value = 'sequential';
    goal.value         = '';
  }
});

function create() {
  emit('create', selectedTopo.value, goal.value.trim() || 'Insert your goal here.');
}
function close() { emit('close'); }
</script>

<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal" role="dialog" aria-modal="true" aria-label="Neuer Swarm">

      <h3 class="modal-title">Neuer Swarm</h3>

      <p class="section-label">Topologie</p>
      <div class="topo-grid">
        <button
          v-for="t in ALL_TOPOLOGIES"
          :key="t"
          class="topo-card"
          :class="{ selected: selectedTopo === t }"
          :style="selectedTopo === t ? `--card-accent: ${TOPOLOGY_COLORS[t]}` : ''"
          @click="selectedTopo = t"
          type="button"
        >
          <span class="topo-dot" :style="`background: ${TOPOLOGY_COLORS[t]}`" />
          <span class="topo-name">{{ TOPOLOGY_LABELS[t] }}</span>
          <span class="topo-desc">{{ TOPOLOGY_DESCRIPTIONS[t] }}</span>
        </button>
      </div>

      <label class="section-label" for="nsm-goal">Ziel / Goal</label>
      <textarea
        id="nsm-goal"
        v-model="goal"
        class="goal-input"
        rows="3"
        placeholder="Was soll der Swarm erreichen?"
        autofocus
      />

      <div class="modal-actions">
        <button class="btn-cancel" @click="close" type="button">Abbrechen</button>
        <button class="btn-create" @click="create" type="button">▶ Erstellen</button>
      </div>

    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.modal {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius, 8px);
  box-shadow: var(--shadow);
  padding: 1.5rem;
  width: min(680px, 95vw);
  max-height: 90vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.modal-title {
  margin: 0;
  font-size: 1.1rem;
  color: var(--fg);
}

.section-label {
  font-size: 0.78rem;
  color: var(--fg-muted);
  margin: 0.25rem 0 0;
}

/* Topology grid */
.topo-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 0.5rem;
}

.topo-card {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.6rem 0.75rem;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius, 6px);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, box-shadow 0.15s;
  color: var(--fg);
}
.topo-card:hover {
  border-color: var(--fg-muted);
}
.topo-card.selected {
  border-color: var(--card-accent, var(--accent));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--card-accent, var(--accent)) 30%, transparent);
}

.topo-dot {
  display: block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  margin-bottom: 0.15rem;
}

.topo-name {
  font-size: 0.85rem;
  font-weight: 600;
  line-height: 1.2;
}

.topo-desc {
  font-size: 0.72rem;
  color: var(--fg-muted);
  line-height: 1.35;
}

/* Goal input */
.goal-input {
  width: 100%;
  box-sizing: border-box;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius, 4px);
  padding: 0.5rem 0.6rem;
  font-family: var(--font-body);
  font-size: 0.9rem;
  resize: vertical;
  min-height: 4em;
}
.goal-input:focus {
  outline: none;
  border-color: var(--accent);
}

/* Actions */
.modal-actions {
  display: flex;
  gap: 0.5rem;
  justify-content: flex-end;
  margin-top: 0.5rem;
}

button {
  padding: 0.4rem 0.9rem;
  border-radius: var(--radius, 4px);
  border: 1px solid var(--border);
  cursor: pointer;
  font-size: 0.85rem;
  font-family: var(--font-body);
}

.btn-cancel {
  background: var(--bg-card);
  color: var(--fg);
}
.btn-cancel:hover { background: var(--bg-elev); }

.btn-create {
  background: var(--accent);
  color: var(--bg);
  border-color: transparent;
  font-weight: 600;
}
.btn-create:hover { opacity: 0.88; }
</style>

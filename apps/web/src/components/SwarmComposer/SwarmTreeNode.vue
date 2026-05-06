<script setup lang="ts">
/**
 * Recursive Swarm-Tree-Node. Renders one CoordinatorConfig (agent or
 * sub-swarm) as a card. Sub-swarm cards are expandable and render their
 * inner coordinators recursively via this same component.
 */
import { computed, ref } from 'vue';
import type {
  CoordinatorConfig,
  AgentCoordinatorConfig,
  SubSwarmCoordinatorConfig,
  SwarmTopology,
} from '../../types/swarm-composer';
import { TOPOLOGY_LABELS, TOPOLOGY_FAILURE_DEFAULTS, ALL_TOPOLOGIES } from '../../types/swarm-composer';
import { useComposerStore } from '../../stores/composer';

const props = defineProps<{
  node:     CoordinatorConfig;
  parentPath: string[]; // path of containing SwarmConfig
  depth:    number;
  parentTopology?: SwarmTopology;
}>();

const composer = useComposerStore();
const expanded      = ref(true);
const confirmDelete = ref(false);

const isAgent    = computed(() => props.node.kind === 'agent');
const isSubSwarm = computed(() => props.node.kind === 'subSwarm');

const topoColor = computed<string>(() => {
  if (props.node.kind === 'subSwarm') return `var(--topo-${props.node.config.topology})`;
  if (props.parentTopology)            return `var(--topo-${props.parentTopology})`;
  return 'var(--accent, #888)';
});

const status = computed<'idle' | 'running' | 'done' | 'error'>(() => {
  // Derive from runEvents — most recent event for this coord-id wins.
  const targetIds = collectAgentIds(props.node);
  const events = composer.runEvents
    .filter(e => e.agent_id && targetIds.has(e.agent_id))
    .slice(-1)[0];
  if (!events) return 'idle';
  if (events.type.includes('error')) return 'error';
  if (events.type.includes('end') || events.type === 'coordinator:terminate') return 'done';
  return 'running';
});

function collectAgentIds(c: CoordinatorConfig): Set<string> {
  const out = new Set<string>();
  if (c.kind === 'agent') { out.add(c.id); return out; }
  for (const child of c.config.coordinators) {
    for (const id of collectAgentIds(child)) out.add(id);
  }
  return out;
}

const cardClass = computed(() => ({
  'swarm-card': true,
  [`status-${status.value}`]: status.value !== 'idle',
}));

const cardStyle = computed(() => ({ '--topo-color': topoColor.value }));

const ownPath = computed(() => [...props.parentPath, props.node.id]);

function selectThis() {
  if (props.node.kind === 'subSwarm') {
    composer.selectedPath = ownPath.value;
  }
}

function toggleExpanded() { expanded.value = !expanded.value; }

function deleteThis() {
  if (!confirmDelete.value) { confirmDelete.value = true; return; }
  confirmDelete.value = false;
  composer.removeCoordinator(ownPath.value);
}

function addAgentInside() {
  if (props.node.kind !== 'subSwarm') return;
  composer.addAgent(ownPath.value);
}

function addSubswarmInside(topology: SwarmTopology) {
  if (props.node.kind !== 'subSwarm') return;
  composer.addSubSwarm(ownPath.value, topology);
}

function changeFailureMode(mode: 'continue' | 'abort') {
  if (props.node.kind !== 'subSwarm') return;
  composer.setSubSwarmFailureMode(props.parentPath, props.node.id, mode);
}

function changeInnerTopology(topology: SwarmTopology) {
  if (props.node.kind !== 'subSwarm') return;
  composer.setTopology(ownPath.value, topology);
}

function updateAgentField(field: keyof AgentCoordinatorConfig, value: string | number) {
  if (props.node.kind !== 'agent') return;
  composer.setCoordinatorField(props.parentPath, props.node.id, field, value as never);
}

function updatePrompt(value: string) {
  if (props.node.kind !== 'agent') return;
  composer.setCoordinatorPrompt(props.parentPath, props.node.id, value);
}

const failureDefault = computed(() =>
  props.node.kind === 'subSwarm'
    ? TOPOLOGY_FAILURE_DEFAULTS[props.node.config.topology]
    : 'continue',
);

const effectiveFailureMode = computed(() => {
  if (props.node.kind !== 'subSwarm') return null;
  return props.node.failureMode ?? failureDefault.value;
});
</script>

<template>
  <div :class="cardClass" :style="cardStyle" @click.stop="selectThis">
    <header class="node-header">
      <button
        v-if="isSubSwarm"
        type="button"
        class="btn-icon"
        @click.stop="toggleExpanded"
        :title="expanded ? 'Einklappen' : 'Aufklappen'"
      >{{ expanded ? '▾' : '▸' }}</button>

      <strong class="node-id">{{ node.id }}</strong>

      <span v-if="isAgent" class="topo-badge agent-badge">
        AGENT · {{ (node as AgentCoordinatorConfig).model }}
      </span>
      <span v-if="isSubSwarm" class="topo-badge">
        {{ TOPOLOGY_LABELS[(node as SubSwarmCoordinatorConfig).config.topology] }}
      </span>

      <span class="status-badge" :class="status">{{ status }}</span>

      <span v-if="isSubSwarm" class="failure-toggle" :title="`Default: ${failureDefault}`">
        <button
          :class="{ active: effectiveFailureMode === 'continue' }"
          @click.stop="changeFailureMode('continue')"
        >continue</button>
        <button
          :class="{ active: effectiveFailureMode === 'abort' }"
          @click.stop="changeFailureMode('abort')"
        >abort</button>
      </span>

      <!-- Delete: first click shows confirm, second click deletes -->
      <span class="node-delete-area" @click.stop>
        <span v-if="confirmDelete" class="delete-confirm-inline">
          <span class="delete-confirm-q">Löschen?</span>
          <button class="btn-danger-sm" @click.stop="deleteThis">Ja</button>
          <button class="btn-sm" @click.stop="confirmDelete = false">Nein</button>
        </span>
        <button v-else class="btn-delete" @click.stop="deleteThis" title="Löschen">✕</button>
      </span>
    </header>

    <!-- Agent body -->
    <div v-if="isAgent" class="coord-edit" @click.stop>
      <label>Rolle</label>
      <input
        type="text"
        :value="(node as AgentCoordinatorConfig).role"
        @input="updateAgentField('role', ($event.target as HTMLInputElement).value)"
        placeholder="z. B. judge_security"
      >
      <label>Modell · max Turns</label>
      <div class="model-row">
        <select
          :value="(node as AgentCoordinatorConfig).model"
          @change="updateAgentField('model', ($event.target as HTMLSelectElement).value as never)"
        >
          <option value="haiku">haiku</option>
          <option value="sonnet">sonnet</option>
          <option value="opus">opus</option>
        </select>
        <input
          type="number"
          min="1"
          max="100"
          :value="(node as AgentCoordinatorConfig).maxTurns"
          @input="updateAgentField('maxTurns', Number(($event.target as HTMLInputElement).value))"
          class="turns-input"
        >
      </div>
      <label>System-Prompt-Template</label>
      <textarea
        :value="(node as AgentCoordinatorConfig).systemPromptTemplate"
        @input="updatePrompt(($event.target as HTMLTextAreaElement).value)"
      />
    </div>

    <!-- SubSwarm body -->
    <div v-if="isSubSwarm" v-show="expanded" class="subswarm-body" @click.stop>
      <div class="subswarm-controls">
        <label class="subswarm-label">Topologie:</label>
        <select
          :value="(node as SubSwarmCoordinatorConfig).config.topology"
          @change="changeInnerTopology(($event.target as HTMLSelectElement).value as SwarmTopology)"
        >
          <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
        </select>
        <button type="button" @click="addAgentInside" class="btn-add-agent">+ Agent</button>
        <select
          @change="(e) => { addSubswarmInside((e.target as HTMLSelectElement).value as SwarmTopology); (e.target as HTMLSelectElement).value = ''; }"
          class="subswarm-add-select"
        >
          <option value="">+ Sub-Swarm…</option>
          <option v-for="t in ALL_TOPOLOGIES" :key="t" :value="t">{{ TOPOLOGY_LABELS[t] }}</option>
        </select>
      </div>

      <div class="subswarm-children">
        <SwarmTreeNode
          v-for="child in (node as SubSwarmCoordinatorConfig).config.coordinators"
          :key="child.id"
          :node="child"
          :parent-path="ownPath"
          :depth="depth + 1"
          :parent-topology="(node as SubSwarmCoordinatorConfig).config.topology"
        />
        <p v-if="(node as SubSwarmCoordinatorConfig).config.coordinators.length === 0" class="empty-hint">
          Leerer Sub-Swarm — füge Agent oder Sub-Swarm hinzu.
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Node header */
.node-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.node-id {
  font-family: var(--font-mono);
  font-size: 0.85rem;
  color: var(--fg);
}

/* Icon/collapse button */
.btn-icon {
  background: transparent;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 0.9rem;
  padding: 0.1rem 0.2rem;
  line-height: 1;
}
.btn-icon:hover { color: var(--fg); }

/* Agent badge — neutral background since color comes from parent topology */
.agent-badge {
  background: var(--bg-card);
  border: 1px solid var(--border);
  color: var(--fg-muted);
}

/* Delete controls */
.node-delete-area { margin-left: auto; display: flex; align-items: center; gap: 0.25rem; }
.btn-delete {
  background: transparent;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font-size: 0.8rem;
  padding: 0.1rem 0.3rem;
  border-radius: var(--radius, 3px);
}
.btn-delete:hover { color: var(--danger); }

.delete-confirm-inline {
  display: flex;
  align-items: center;
  gap: 0.2rem;
}
.delete-confirm-q {
  font-size: 0.72rem;
  color: var(--danger);
  font-weight: 600;
}
.btn-danger-sm, .btn-sm {
  padding: 0.1rem 0.35rem;
  border-radius: var(--radius, 3px);
  border: 1px solid var(--border);
  cursor: pointer;
  font-size: 0.68rem;
  font-family: var(--font-body);
  background: var(--bg-elev);
  color: var(--fg);
}
.btn-danger-sm {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
}
.btn-danger-sm:hover { background: color-mix(in srgb, var(--danger) 10%, var(--bg)); }

/* Agent edit form */
.model-row { display: flex; gap: 0.5rem; }
.turns-input { width: 5em; }

/* SubSwarm layout */
.subswarm-body { margin-top: 0.5rem; }
.subswarm-controls {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-bottom: 0.5rem;
  flex-wrap: wrap;
}
.subswarm-label {
  font-size: 0.75rem;
  color: var(--fg-muted);
}
.btn-add-agent { margin-left: auto; }
.subswarm-add-select { font-size: 0.8rem; }

.subswarm-children {
  margin-left: 1rem;
  border-left: 2px dashed var(--border);
  padding-left: 0.75rem;
}

.empty-hint {
  color: var(--fg-muted);
  font-style: italic;
  padding: 0.5rem 0;
  font-size: 0.82rem;
}
</style>

<script setup lang="ts">
/**
 * Preset browser sidebar. Lists built-in + user presets, supports filter
 * by category + search + only-user / include-hidden toggles. Click a
 * preset to load it into the composer.
 *
 * No browser dialogs (prompt/alert/confirm) — all feedback is inline.
 */
import { ref, computed, onMounted } from 'vue';
import { swarmComposerApi, type PresetFilter } from '../../api-composer';
import type { SwarmPresetRow, SwarmTopology } from '../../types/swarm-composer';
import { useComposerStore } from '../../stores/composer';
import { TOPOLOGY_LABELS } from '../../types/swarm-composer';
import NewSwarmModal from './NewSwarmModal.vue';

const composer = useComposerStore();
const presets        = ref<SwarmPresetRow[]>([]);
const loading        = ref(false);
const error          = ref<string | null>(null);
const searchQuery    = ref('');
const categoryFilter = ref<string | null>(null);
const onlyUser       = ref(false);
const includeHidden  = ref(false);
const showNewModal   = ref(false);
// Per-card inline delete confirm: stores preset id being confirmed
const confirmDeleteId = ref<string | null>(null);

const CATEGORY_ICONS: Record<string, string> = {
  review:    '🛡️',
  build:     '🔧',
  sync:      '🔄',
  debug:     '🪲',
  test:      '✅',
  docs:      '📚',
  planning:  '📋',
  fullstack: '🌐',
  general:   '✨',
};

async function refresh() {
  loading.value = true;
  error.value   = null;
  try {
    const filter: PresetFilter = {};
    if (categoryFilter.value)  filter.category       = categoryFilter.value;
    if (onlyUser.value)        filter.only_user      = true;
    if (includeHidden.value)   filter.include_hidden = true;
    const result = await swarmComposerApi.listPresets(filter);
    presets.value = result.presets;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    presets.value = [];
  } finally { loading.value = false; }
}

onMounted(refresh);

const categories = computed(() => {
  const set = new Set<string>();
  for (const p of presets.value) set.add(p.category);
  return Array.from(set).sort();
});

const filtered = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return presets.value;
  return presets.value.filter(p =>
    p.name.toLowerCase().includes(q)
    || p.description.toLowerCase().includes(q)
    || p.tags.some(t => t.toLowerCase().includes(q)),
  );
});

function statsFor(p: SwarmPresetRow) {
  const counts = countNested(p.config.coordinators, 0);
  return { count: counts.count, depth: counts.depth };
}
function countNested(coords: SwarmPresetRow['config']['coordinators'], depth: number): { count: number; depth: number } {
  let count = coords.length;
  let maxDepth = depth;
  for (const c of coords) {
    if (c.kind === 'subSwarm') {
      const inner = countNested(c.config.coordinators, depth + 1);
      count += inner.count;
      if (inner.depth > maxDepth) maxDepth = inner.depth;
    }
  }
  return { count, depth: maxDepth };
}

async function open(p: SwarmPresetRow) {
  await composer.loadFromPreset(p.id);
}

async function clone(p: SwarmPresetRow) {
  try {
    const cloned = await swarmComposerApi.clonePreset(p.id);
    await composer.loadFromPreset(cloned.id);
    refresh();
  } catch (e) {
    error.value = 'Klonen fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e));
  }
}

function exportPreset(p: SwarmPresetRow) {
  window.open(swarmComposerApi.exportPresetUrl(p.id), '_blank');
}

async function toggleHidden(p: SwarmPresetRow) {
  if (p.is_builtin !== 1) return;
  try {
    if (p.hidden === 1) await swarmComposerApi.unhidePreset(p.id);
    else                await swarmComposerApi.hidePreset(p.id);
    await refresh();
  } catch (e) {
    error.value = String(e);
  }
}

function askDelete(p: SwarmPresetRow) {
  confirmDeleteId.value = p.id;
}

async function confirmDelete(p: SwarmPresetRow) {
  if (p.is_builtin === 1) return;
  confirmDeleteId.value = null;
  try {
    await swarmComposerApi.deletePreset(p.id);
    refresh();
  } catch (e) {
    error.value = String(e);
  }
}

function cancelDelete() {
  confirmDeleteId.value = null;
}

const fileInput = ref<HTMLInputElement | null>(null);
function openImportPicker() { fileInput.value?.click(); }
async function onImportFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file  = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    await swarmComposerApi.importPreset(json);
    await refresh();
  } catch (e) {
    error.value = 'Import fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e));
  } finally { input.value = ''; }
}

function handleCreate(topo: SwarmTopology, goal: string) {
  composer.loadEmpty(topo, goal);
  showNewModal.value = false;
}

function topoFor(p: SwarmPresetRow): string {
  return TOPOLOGY_LABELS[p.config.topology] ?? p.config.topology;
}
</script>

<template>
  <div class="preset-browser">
    <header class="browser-header">
      <h3 class="browser-title">Vorlagen</h3>
      <button @click="showNewModal = true" title="Neuen Swarm beginnen">+ Neu</button>
      <button @click="openImportPicker" title="JSON importieren">⇪</button>
      <input type="file" accept=".json,application/json" ref="fileInput" @change="onImportFile" class="hidden-file">
    </header>

    <input
      v-model="searchQuery"
      placeholder="Suche…"
      type="search"
      class="search-input"
    />

    <div class="category-filter">
      <button
        :class="{ active: categoryFilter === null }"
        @click="categoryFilter = null; refresh()"
      >Alle</button>
      <button
        v-for="cat in categories" :key="cat"
        :class="{ active: categoryFilter === cat }"
        @click="categoryFilter = cat; refresh()"
        :title="cat"
      >{{ CATEGORY_ICONS[cat] ?? '✨' }}</button>
    </div>

    <label class="toggle-label">
      <input type="checkbox" v-model="onlyUser" @change="refresh"> nur eigene
    </label>
    <label class="toggle-label">
      <input type="checkbox" v-model="includeHidden" @change="refresh"> versteckte einblenden
    </label>

    <div v-if="error" class="error-banner">
      <span>{{ error }}</span>
      <button class="error-close" @click="error = null">✕</button>
    </div>

    <div v-if="loading" class="status-msg">Lade…</div>
    <div v-else-if="!error && filtered.length === 0" class="status-msg">
      Keine Vorlagen.
      <a href="#" @click.prevent="openImportPicker">Importieren</a>?
    </div>

    <ul class="preset-list">
      <li
        v-for="p in filtered"
        :key="p.id"
        class="preset-card"
        :class="{ active: composer.loadedPresetId === p.id }"
      >
        <div class="card-header">
          <span class="card-icon">{{ CATEGORY_ICONS[p.category] ?? '✨' }}</span>
          <strong class="card-name">{{ p.name }}</strong>
          <span v-if="p.is_builtin" title="Built-in" class="card-badge">🔒</span>
          <span v-if="p.hidden" title="Versteckt" class="card-badge muted">🙈</span>
        </div>

        <div class="card-desc">{{ p.description }}</div>

        <div class="card-tags">
          <span class="topo-badge" :style="{ background: `var(--topo-${p.config.topology})` }">{{ topoFor(p) }}</span>
          <span v-for="t in p.tags" :key="t" class="tag">{{ t }}</span>
        </div>

        <div class="card-stats">{{ statsFor(p).count }} Knoten · Tiefe {{ statsFor(p).depth }}</div>

        <!-- Normal actions -->
        <div v-if="confirmDeleteId !== p.id" class="card-actions">
          <button @click="open(p)">Öffnen</button>
          <button @click="clone(p)">Klonen</button>
          <button @click="exportPreset(p)">Export</button>
          <button v-if="p.is_builtin" @click="toggleHidden(p)">
            {{ p.hidden ? 'Einblenden' : 'Verstecken' }}
          </button>
          <button v-else @click="askDelete(p)" class="btn-danger">Löschen</button>
        </div>

        <!-- Inline delete confirmation -->
        <div v-else class="delete-confirm">
          <span>Wirklich löschen?</span>
          <button @click="confirmDelete(p)" class="btn-danger">Ja</button>
          <button @click="cancelDelete">Nein</button>
        </div>
      </li>
    </ul>

    <NewSwarmModal :open="showNewModal" @close="showNewModal = false" @create="handleCreate" />
  </div>
</template>

<style scoped>
.preset-browser {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  height: 100%;
}

/* Header */
.browser-header {
  display: flex;
  gap: 0.4rem;
  align-items: center;
}
.browser-title {
  margin: 0;
  flex: 1;
  font-size: 1rem;
  color: var(--fg);
}
.hidden-file { display: none; }

/* Search */
.search-input {
  width: 100%;
  padding: 0.35rem 0.5rem;
  box-sizing: border-box;
  background: var(--bg);
  color: var(--fg);
  border: 1px solid var(--border);
  border-radius: var(--radius, 4px);
  font-family: var(--font-body);
  font-size: 0.85rem;
}

/* Category filter */
.category-filter {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

/* Toggles */
.toggle-label {
  display: block;
  font-size: 0.75rem;
  color: var(--fg-muted);
  cursor: pointer;
}

/* Error banner */
.error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  background: color-mix(in srgb, var(--danger) 12%, var(--bg-elev));
  border: 1px solid var(--danger);
  border-radius: var(--radius, 4px);
  padding: 0.35rem 0.6rem;
  font-size: 0.78rem;
  color: var(--danger);
}
.error-close {
  background: transparent !important;
  border: none !important;
  color: var(--danger) !important;
  padding: 0 0.2rem;
  cursor: pointer;
  flex-shrink: 0;
}

.status-msg {
  font-style: italic;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

/* Preset list */
.preset-list {
  list-style: none;
  padding: 0;
  margin: 0;
  overflow-y: auto;
  flex: 1;
}

.preset-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius, 6px);
  padding: 0.5rem;
  margin-bottom: 0.4rem;
}
.preset-card.active {
  border-color: var(--accent);
}

.card-header {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-bottom: 0.2rem;
}
.card-icon { font-size: 1rem; }
.card-name { flex: 1; font-size: 0.82rem; color: var(--fg); }
.card-badge { font-size: 0.7rem; }
.card-badge.muted { opacity: 0.5; }

.card-desc {
  font-size: 0.73rem;
  color: var(--fg-muted);
  margin-bottom: 0.3rem;
  line-height: 1.35;
}

.card-tags {
  display: flex;
  gap: 0.25rem;
  flex-wrap: wrap;
  margin-bottom: 0.25rem;
}
.tag {
  font-size: 0.65rem;
  padding: 0.05rem 0.3rem;
  border-radius: var(--radius, 3px);
  background: var(--bg-elev);
  border: 1px solid var(--border);
  color: var(--fg-muted);
}

.card-stats {
  font-size: 0.68rem;
  color: var(--fg-muted);
  margin-bottom: 0.35rem;
}

.card-actions,
.delete-confirm {
  display: flex;
  gap: 0.25rem;
  flex-wrap: wrap;
  align-items: center;
}
.delete-confirm span {
  font-size: 0.72rem;
  color: var(--danger);
  font-weight: 600;
}

/* Buttons */
button {
  padding: 0.2rem 0.45rem;
  border-radius: var(--radius, 4px);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--fg);
  cursor: pointer;
  font-size: 0.72rem;
  font-family: var(--font-body);
}
button:hover:not(:disabled) { background: var(--bg); }
button.active {
  background: var(--accent);
  color: var(--bg);
  border-color: transparent;
}
.btn-danger {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
}
.btn-danger:hover { background: color-mix(in srgb, var(--danger) 12%, var(--bg)); }
</style>

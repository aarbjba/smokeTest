<script setup lang="ts">
/**
 * Preset browser sidebar. Lists built-in + user presets, supports filter
 * by category + search + only-user / include-hidden toggles. Click a
 * preset to load it into the composer.
 */
import { ref, computed, onMounted } from 'vue';
import { swarmComposerApi, type PresetFilter } from '../../api-composer';
import type { SwarmPresetRow, SwarmTopology } from '../../types/swarm-composer';
import { useComposerStore } from '../../stores/composer';
import { TOPOLOGY_LABELS } from '../../types/swarm-composer';

const composer = useComposerStore();
const presets        = ref<SwarmPresetRow[]>([]);
const loading        = ref(false);
const error          = ref<string | null>(null);
const searchQuery    = ref('');
const categoryFilter = ref<string | null>(null);
const onlyUser       = ref(false);
const includeHidden  = ref(false);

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
    alert('Klonen fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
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
  } catch (e) { alert(String(e)); }
}

async function deletePreset(p: SwarmPresetRow) {
  if (p.is_builtin === 1) return;
  if (!confirm(`User-Vorlage "${p.name}" wirklich löschen?`)) return;
  try {
    await swarmComposerApi.deletePreset(p.id);
    refresh();
  } catch (e) { alert(String(e)); }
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
    alert('Import fehlgeschlagen: ' + (e instanceof Error ? e.message : String(e)));
  } finally { input.value = ''; }
}

function startEmpty() {
  const topo = prompt('Topologie für neuen Composer-Tree:', 'sequential') as SwarmTopology | null;
  if (!topo) return;
  const goal = prompt('Goal:', '') ?? '';
  composer.loadEmpty(topo, goal);
}

function topoFor(p: SwarmPresetRow): string {
  return TOPOLOGY_LABELS[p.config.topology] ?? p.config.topology;
}
</script>

<template>
  <div class="preset-browser">
    <header style="display: flex; gap: 0.5rem; align-items: center; margin-bottom: 0.5rem;">
      <h3 style="margin: 0; flex: 1;">Vorlagen</h3>
      <button @click="startEmpty" title="Leer beginnen">+ Neu</button>
      <button @click="openImportPicker" title="JSON importieren">⇪</button>
      <input type="file" accept=".json,application/json" ref="fileInput" @change="onImportFile" style="display: none;">
    </header>

    <input
      v-model="searchQuery"
      placeholder="Suche…"
      type="search"
      style="width: 100%; padding: 0.35rem 0.5rem; margin-bottom: 0.5rem; box-sizing: border-box;"
    />

    <div style="display: flex; flex-wrap: wrap; gap: 0.25rem; margin-bottom: 0.5rem;">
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

    <label style="display: block; font-size: 0.75rem; margin-bottom: 0.25rem;">
      <input type="checkbox" v-model="onlyUser" @change="refresh"> nur eigene
    </label>
    <label style="display: block; font-size: 0.75rem; margin-bottom: 0.5rem;">
      <input type="checkbox" v-model="includeHidden" @change="refresh"> versteckte einblenden
    </label>

    <div v-if="loading" style="color: var(--muted, #888); font-style: italic;">Lade…</div>
    <div v-else-if="error" style="color: #f44336;">Fehler: {{ error }}</div>
    <div v-else-if="filtered.length === 0" style="color: var(--muted, #888);">
      Keine Vorlagen.
      <a href="#" @click.prevent="openImportPicker">Importieren</a>?
    </div>

    <ul style="list-style: none; padding: 0; margin: 0;">
      <li
        v-for="p in filtered"
        :key="p.id"
        class="preset-card"
        :class="{ active: composer.loadedPresetId === p.id }"
      >
        <div style="display: flex; align-items: center; gap: 0.4rem;">
          <span style="font-size: 1.1rem;">{{ CATEGORY_ICONS[p.category] ?? '✨' }}</span>
          <strong style="flex: 1; font-size: 0.85rem;">{{ p.name }}</strong>
          <span v-if="p.is_builtin" title="Built-in" style="font-size: 0.7rem;">🔒</span>
          <span v-if="p.hidden" title="Versteckt" style="font-size: 0.7rem; opacity: 0.5;">🙈</span>
        </div>
        <div style="font-size: 0.75rem; color: var(--muted, #aaa); margin: 0.25rem 0;">
          {{ p.description }}
        </div>
        <div style="display: flex; gap: 0.25rem; flex-wrap: wrap; margin-bottom: 0.25rem;">
          <span class="topo-badge" :style="{ '--topo-color': `var(--topo-${p.config.topology})`, background: `var(--topo-${p.config.topology})` }">{{ topoFor(p) }}</span>
          <span v-for="t in p.tags" :key="t" style="font-size: 0.65rem; padding: 0.05rem 0.3rem; border-radius: 4px; background: #1f232c; color: var(--muted, #aaa);">{{ t }}</span>
        </div>
        <div style="font-size: 0.7rem; color: var(--muted, #888); margin-bottom: 0.4rem;">
          {{ statsFor(p).count }} Knoten · Tiefe {{ statsFor(p).depth }}
        </div>
        <div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">
          <button @click="open(p)" style="font-size: 0.7rem;">Öffnen</button>
          <button @click="clone(p)" style="font-size: 0.7rem;">Klonen</button>
          <button @click="exportPreset(p)" style="font-size: 0.7rem;">Export</button>
          <button v-if="p.is_builtin" @click="toggleHidden(p)" style="font-size: 0.7rem;">
            {{ p.hidden ? 'Einblenden' : 'Verstecken' }}
          </button>
          <button v-else @click="deletePreset(p)" style="font-size: 0.7rem; color: #b66;">Löschen</button>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.preset-card {
  background: #14171c;
  padding: 0.5rem;
  border-radius: 6px;
  margin-bottom: 0.5rem;
  border: 1px solid transparent;
}
.preset-card.active {
  border-color: var(--accent, #00bcd4);
}
button.active {
  background: var(--accent, #00bcd4);
  color: #0a0c10;
  border-color: transparent;
}
button {
  padding: 0.2rem 0.4rem;
  border-radius: 4px;
  border: 1px solid var(--border, #333);
  background: var(--btn-bg, #1f232c);
  color: var(--text, #e0e0e0);
  cursor: pointer;
}
button:hover { background: var(--btn-hover, #2a2f3a); }
</style>

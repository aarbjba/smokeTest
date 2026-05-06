<script setup lang="ts">
/**
 * Hand-rolled syntax-highlighted JSON preview, no external dependency.
 * Uses regex-based tokenizer; cheap enough for SwarmConfig sizes (max 30 nodes).
 */
import { computed } from 'vue';
import { useComposerStore } from '../../stores/composer';

const composer = useComposerStore();

const jsonString = computed(() => {
  if (!composer.tree) return '';
  try { return JSON.stringify(composer.tree, null, 2); }
  catch { return '(serialization error)'; }
});

const highlighted = computed(() => {
  const json = jsonString.value;
  if (!json) return '';
  // Escape HTML, then replace token classes.
  const escaped = json
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped.replace(
    /("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      let cls = 'json-number';
      if (/^"/.test(match)) {
        cls = /:$/.test(match) ? 'json-key' : 'json-string';
      } else if (/true|false/.test(match)) {
        cls = 'json-bool';
      } else if (/null/.test(match)) {
        cls = 'json-null';
      }
      return `<span class="${cls}">${match}</span>`;
    },
  );
});

function copyJson() {
  if (!navigator.clipboard) return;
  navigator.clipboard.writeText(jsonString.value).catch(() => { /* ignore */ });
}
</script>

<template>
  <div style="display: flex; flex-direction: column; height: 100%;">
    <header style="display: flex; gap: 0.5rem; align-items: center; padding-bottom: 0.5rem;">
      <strong style="flex: 1;">JSON-Vorschau</strong>
      <span style="font-size: 0.75rem; color: var(--muted, #888);">
        {{ composer.treeStats.nodeCount }} Knoten · Tiefe {{ composer.treeStats.depth }}
      </span>
      <button type="button" @click="copyJson" title="Kopieren">📋</button>
    </header>
    <pre v-if="composer.tree" class="json-preview" v-html="highlighted" />
    <div v-else style="color: var(--muted, #888); padding: 1rem; font-style: italic;">
      Kein Tree geladen.
    </div>
  </div>
</template>

<style scoped>
button {
  padding: 0.2rem 0.5rem;
  border: 1px solid var(--border, #333);
  border-radius: 4px;
  background: transparent;
  color: var(--text, #e0e0e0);
  cursor: pointer;
}
</style>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { BOARD_STATUSES, STATUS_LABELS, STATUS_ICONS } from '../types';
import { useTodosStore } from '../stores/todos';
import { useBoardColumns } from '../composables/useBoardColumns';

const todos = useTodosStore();
const { hiddenCount, isVisible, toggle, showAll } = useBoardColumns();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

function onDocClick(ev: MouseEvent) {
  if (open.value && root.value && !root.value.contains(ev.target as Node)) open.value = false;
}
function onKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Escape') open.value = false;
}
onMounted(() => {
  document.addEventListener('click', onDocClick);
  window.addEventListener('keydown', onKeydown);
});
onUnmounted(() => {
  document.removeEventListener('click', onDocClick);
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div ref="root" class="column-menu">
    <button
      type="button"
      class="ghost trigger"
      :class="{ active: hiddenCount > 0 }"
      :title="hiddenCount > 0 ? `${hiddenCount} Spalte(n) ausgeblendet` : 'Spalten ein-/ausblenden'"
      @click="open = !open"
    >
      <span>▦ Spalten</span>
      <span v-if="hiddenCount > 0" class="badge">{{ hiddenCount }}</span>
    </button>

    <div v-if="open" class="menu" role="menu">
      <button
        v-for="s in BOARD_STATUSES"
        :key="s"
        type="button"
        class="item"
        role="menuitemcheckbox"
        :aria-checked="isVisible(s)"
        @click="toggle(s)"
      >
        <span class="check" :class="{ on: isVisible(s) }">{{ isVisible(s) ? '☑' : '☐' }}</span>
        <span class="icon">{{ STATUS_ICONS[s] }}</span>
        <span class="label">{{ STATUS_LABELS[s] }}</span>
        <span class="count">{{ todos.byStatus(s).length }}</span>
      </button>
      <button v-if="hiddenCount > 0" type="button" class="show-all" @click="showAll">
        Alle anzeigen
      </button>
    </div>
  </div>
</template>

<style scoped>
.column-menu { position: relative; display: inline-flex; }
.trigger { display: inline-flex; align-items: center; gap: 0.35rem; }
.trigger.active { color: var(--accent); border-color: var(--accent); }
.trigger .badge {
  background: var(--accent);
  color: #fff;
  border-radius: 999px;
  padding: 0 0.4rem;
  font-size: 0.7rem;
  line-height: 1.4;
}
.menu {
  position: absolute;
  top: calc(100% + 0.35rem);
  right: 0;
  z-index: 50;
  min-width: 16rem;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
  padding: 0.35rem;
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}
.item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  padding: 0.4rem 0.5rem;
  background: transparent;
  border: none;
  border-radius: var(--radius);
  color: var(--fg);
  cursor: pointer;
  text-align: left;
  font-size: 0.9rem;
}
.item:hover { background: var(--bg-card); }
.item .check { width: 1.1rem; color: var(--fg-muted); }
.item .check.on { color: var(--accent); }
.item .label { flex: 1; }
.item .count {
  color: var(--fg-muted);
  background: var(--bg-card);
  border-radius: 999px;
  padding: 0 0.5rem;
  font-size: 0.8rem;
}
.show-all {
  margin-top: 0.2rem;
  padding: 0.4rem 0.5rem;
  background: transparent;
  border: none;
  border-top: 1px solid var(--border);
  border-radius: 0;
  color: var(--accent);
  cursor: pointer;
  font-size: 0.85rem;
  text-align: left;
}
.show-all:hover { color: var(--fg); }
</style>

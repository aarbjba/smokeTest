import { ref, computed } from 'vue';
import { BOARD_STATUSES, type TodoStatus } from '../types';

// Which board columns the user has hidden. Stored as the HIDDEN set (not the
// visible one) so that statuses added in a future release default to visible.
// Singleton module-level state: the dropdown and the board share one source.
const KEY = 'werkbank:hidden-columns';

function load(): Set<TodoStatus> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((s): s is TodoStatus => BOARD_STATUSES.includes(s)) : []);
  } catch {
    return new Set();
  }
}

const hidden = ref<Set<TodoStatus>>(load());

function persist() {
  localStorage.setItem(KEY, JSON.stringify([...hidden.value]));
}

export function useBoardColumns() {
  const visibleStatuses = computed(() => BOARD_STATUSES.filter((s) => !hidden.value.has(s)));
  const hiddenCount = computed(() => hidden.value.size);

  function isVisible(s: TodoStatus): boolean {
    return !hidden.value.has(s);
  }

  // Toggle a column. Refuses to hide the last remaining column so the board is
  // never empty.
  function toggle(s: TodoStatus) {
    const next = new Set(hidden.value);
    if (next.has(s)) {
      next.delete(s);
    } else {
      if (BOARD_STATUSES.length - next.size <= 1) return;
      next.add(s);
    }
    hidden.value = next;
    persist();
  }

  function showAll() {
    hidden.value = new Set();
    persist();
  }

  return { visibleStatuses, hiddenCount, isVisible, toggle, showAll };
}

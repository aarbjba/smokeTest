<script setup lang="ts">
/** Save-as-preset modal — collects name/category/tags/description. */
import { ref, watch } from 'vue';
import { useComposerStore } from '../../stores/composer';

const props = defineProps<{ open: boolean }>();
const emit  = defineEmits<{ (e: 'close'): void; (e: 'saved', id: string): void }>();

const composer = useComposerStore();

const name        = ref('');
const category    = ref('build');
const description = ref('');
const tagsRaw     = ref('');
const error       = ref<string | null>(null);
const saving      = ref(false);

const CATEGORIES = ['review', 'build', 'sync', 'debug', 'test', 'docs', 'planning', 'fullstack', 'general'];

watch(() => props.open, (open) => {
  if (open) {
    name.value = composer.tree?.goal.slice(0, 60) ?? '';
    error.value = null;
  }
});

function close() { emit('close'); }

async function save() {
  if (!name.value.trim()) { error.value = 'Name fehlt'; return; }
  saving.value = true;
  error.value  = null;
  try {
    const tags = tagsRaw.value.split(',').map(t => t.trim()).filter(Boolean);
    const result = await composer.saveAsPreset(name.value.trim(), category.value, tags, description.value.trim());
    emit('saved', result.id);
    close();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="modal-backdrop" @click.self="close">
    <div class="modal">
      <h3 style="margin: 0 0 1rem;">Als Vorlage speichern</h3>
      <label>Name</label>
      <input v-model="name" type="text" maxlength="120" autofocus>
      <label>Kategorie</label>
      <select v-model="category">
        <option v-for="c in CATEGORIES" :key="c" :value="c">{{ c }}</option>
      </select>
      <label>Tags (komma-getrennt)</label>
      <input v-model="tagsRaw" type="text" placeholder="z. B. vue3, mobile, capacitor">
      <label>Beschreibung</label>
      <textarea v-model="description" rows="3" />
      <p v-if="error" style="color: #f44336;">{{ error }}</p>
      <div style="display: flex; gap: 0.5rem; justify-content: flex-end; margin-top: 1rem;">
        <button @click="close">Abbrechen</button>
        <button @click="save" :disabled="saving" style="background: var(--accent, #00bcd4); color: #0a0c10; border-color: transparent;">
          {{ saving ? 'Speichere…' : 'Speichern' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed; inset: 0;
  background: rgba(0,0,0,0.6);
  display: flex; align-items: center; justify-content: center;
  z-index: 1000;
}
.modal {
  background: #1a1d24;
  padding: 1.5rem;
  border-radius: 8px;
  min-width: 400px;
  max-width: 600px;
  display: flex; flex-direction: column; gap: 0.4rem;
}
input, select, textarea {
  background: #0d0f13;
  color: var(--text, #e0e0e0);
  border: 1px solid var(--border, #333);
  padding: 0.4rem 0.5rem;
  border-radius: 4px;
  font-family: inherit;
}
label { font-size: 0.8rem; color: var(--muted, #aaa); margin-top: 0.5rem; }
button {
  padding: 0.4rem 0.8rem;
  border-radius: 4px;
  border: 1px solid var(--border, #333);
  background: var(--btn-bg, #1f232c);
  color: var(--text, #e0e0e0);
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--btn-hover, #2a2f3a); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
</style>

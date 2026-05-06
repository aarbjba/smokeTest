/**
 * Swarm Composer API helpers — separate from the legacy `api.ts` to avoid
 * tangling the existing exports. Talks to `/api/swarm/*` routes.
 */
import type {
  SwarmConfig,
  SwarmPreset,
  SwarmPresetRow,
  SwarmEvent,
  ValidationResult,
} from './types/swarm-composer';

async function jsonFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(`/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    let msg = resp.statusText;
    try { msg = JSON.parse(body).error ?? msg; } catch { /* ignore */ }
    throw new Error(`${resp.status}: ${msg}`);
  }
  if (resp.status === 204) return undefined as T;
  return (await resp.json()) as T;
}

export interface PresetFilter {
  category?:        string;
  tag?:             string;
  only_user?:       boolean;
  include_hidden?:  boolean;
}

export const swarmComposerApi = {
  // ── Preset CRUD ─────────────────────────────────────────────────────────
  listPresets(filter: PresetFilter = {}): Promise<{ presets: SwarmPresetRow[] }> {
    const sp = new URLSearchParams();
    if (filter.category)       sp.set('category',       filter.category);
    if (filter.tag)            sp.set('tag',            filter.tag);
    if (filter.only_user)      sp.set('only_user',      '1');
    if (filter.include_hidden) sp.set('include_hidden', '1');
    const qs = sp.toString();
    return jsonFetch<{ presets: SwarmPresetRow[] }>(`/swarm/presets${qs ? `?${qs}` : ''}`);
  },
  getPreset(id: string): Promise<SwarmPresetRow> {
    return jsonFetch<{ preset: SwarmPresetRow }>(`/swarm/presets/${encodeURIComponent(id)}`)
      .then(r => r.preset);
  },
  createPreset(preset: SwarmPreset): Promise<{ id: string }> {
    return jsonFetch<{ id: string }>(`/swarm/presets`, {
      method: 'POST', body: JSON.stringify(preset),
    });
  },
  updatePreset(id: string, preset: SwarmPreset): Promise<{ id: string }> {
    return jsonFetch<{ id: string }>(`/swarm/presets/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(preset),
    });
  },
  deletePreset(id: string): Promise<void> {
    return jsonFetch<void>(`/swarm/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  clonePreset(id: string, newId?: string, newName?: string): Promise<SwarmPresetRow> {
    return jsonFetch<{ preset: SwarmPresetRow }>(`/swarm/presets/${encodeURIComponent(id)}/clone`, {
      method: 'POST', body: JSON.stringify({ new_id: newId, new_name: newName }),
    }).then(r => r.preset);
  },
  importPreset(json: SwarmPreset, opts: { force_id_suffix?: boolean } = {}): Promise<{ id: string }> {
    const qs = opts.force_id_suffix ? '?force_id_suffix=1' : '';
    return jsonFetch<{ id: string }>(`/swarm/presets/import${qs}`, {
      method: 'POST', body: JSON.stringify(json),
    });
  },
  exportPresetUrl(id: string): string {
    return `/api/swarm/presets/${encodeURIComponent(id)}/export`;
  },
  hidePreset(id: string): Promise<void> {
    return jsonFetch<void>(`/swarm/presets/${encodeURIComponent(id)}/hide`, { method: 'POST' });
  },
  unhidePreset(id: string): Promise<void> {
    return jsonFetch<void>(`/swarm/presets/${encodeURIComponent(id)}/unhide`, { method: 'POST' });
  },

  // ── Validation + Run ────────────────────────────────────────────────────
  validate(config: SwarmConfig): Promise<ValidationResult> {
    return jsonFetch<ValidationResult>(`/swarm/validate`, {
      method: 'POST', body: JSON.stringify({ config }),
    });
  },
  runAsync(config: SwarmConfig): Promise<{ runId: string; status: string }> {
    return jsonFetch<{ runId: string; status: string }>(`/swarm/run-async`, {
      method: 'POST', body: JSON.stringify({ config }),
    });
  },
  abortRun(runId: string): Promise<void> {
    return jsonFetch<void>(`/swarm/runs/${encodeURIComponent(runId)}/abort`, { method: 'POST' }).catch(() => {});
  },

  // ── SSE subscription ────────────────────────────────────────────────────
  subscribeToRun(
    runId: string,
    onEvent: (event: SwarmEvent) => void,
    onClose?: () => void,
  ): EventSource {
    const es = new EventSource(`/api/swarm/runs/${encodeURIComponent(runId)}/stream`);
    es.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data) as SwarmEvent;
        onEvent(data);
      } catch { /* ignore non-json */ }
    };
    es.onerror = () => {
      es.close();
      onClose?.();
    };
    return es;
  },
};

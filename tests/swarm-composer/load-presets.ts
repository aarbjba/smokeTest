import { BUILTIN_PRESETS } from '../../apps/api/src/services/swarm-presets/index.js';

const out = BUILTIN_PRESETS.map(p => ({ id: p.id, name: p.name, config: p.config }));
process.stdout.write(JSON.stringify(out));

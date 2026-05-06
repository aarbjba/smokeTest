import { BUILTIN_PRESETS } from '../../apps/api/src/services/swarm-presets/index.js';
import { SwarmConfigSchema } from '../../apps/api/src/swarm-schemas.js';
import { validateNesting } from '../../apps/api/src/services/swarm-runtime-langgraph/nesting-validator.js';

const results = BUILTIN_PRESETS.map(p => {
  const zodResult = SwarmConfigSchema.safeParse(p.config);
  const nestResult = validateNesting(p.config);
  return {
    id: p.id,
    name: p.name,
    zodOk: zodResult.success,
    zodErr: zodResult.success ? null : zodResult.error.errors.slice(0, 2).map(e => e.message).join('; '),
    nestOk: nestResult.valid,
    nestErr: nestResult.valid ? null : nestResult.errors.join('; '),
  };
});

process.stdout.write(JSON.stringify(results));

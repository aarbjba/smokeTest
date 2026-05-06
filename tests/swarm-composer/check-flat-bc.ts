import { SwarmConfigSchema } from '../../apps/api/src/swarm-schemas.js';

const flatConfig = {
  goal: 'test backwards compatibility for flat configs',
  topology: 'concurrent',
  coordinators: [
    {
      id: 'worker-1',
      role: 'worker',
      model: 'haiku',
      maxTurns: 3,
      systemPromptTemplate: 'You are a worker agent. Goal: {{goal}}. Execute the task thoroughly.',
      toolPermissions: {
        sendToPeer: true, checkInbox: true, readBlackboard: true,
        writeBlackboard: true, listBlackboard: true, reportProgress: true,
        terminate: true, spawnSubagents: false,
      },
      subagents: [],
    },
  ],
  topologyOptions: {},
  globalTokenLimit: 1_000_000,
  timeoutMs: 60_000,
};

const result = SwarmConfigSchema.safeParse(flatConfig);
if (!result.success) {
  process.stdout.write(JSON.stringify({ ok: false, err: result.error.errors.slice(0, 3).map(e => `${e.path.join('.')}: ${e.message}`).join('; ') }));
} else {
  const kind = result.data.coordinators[0].kind;
  process.stdout.write(JSON.stringify({ ok: kind === 'agent', kind }));
}

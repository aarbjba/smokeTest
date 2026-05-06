/**
 * Frontend type-mirror of `apps/api/src/swarm-schemas.ts` and
 * `apps/api/src/swarm-preset-schema.ts`. Keep in sync manually
 * (CLAUDE.md: "no shared types package").
 */

export type ModelTier = 'opus' | 'sonnet' | 'haiku';

export type SwarmTopology =
  | 'concurrent'
  | 'sequential'
  | 'mixture-of-agents'
  | 'majority-voting'
  | 'round-robin'
  | 'debate-with-judge'
  | 'council-as-judge'
  | 'hierarchical'
  | 'groupchat'
  | 'agent-rearrange'
  | 'graph-workflow'
  | 'heavy-swarm'
  | 'planner-worker';

export type GroupchatSpeakerStrategy = 'round-robin' | 'random' | 'random-dynamic';

export interface ToolPermissions {
  sendToPeer:     boolean;
  checkInbox:     boolean;
  readBlackboard: boolean;
  writeBlackboard:boolean;
  listBlackboard: boolean;
  reportProgress: boolean;
  terminate:      boolean;
  spawnSubagents: boolean;
}

export interface SubagentConfig {
  id:     string;
  name:   string;
  prompt: string;
  model:  ModelTier;
  tools:  string[];
}

export interface AgentCoordinatorConfig {
  kind:                 'agent';
  id:                   string;
  role:                 string;
  model:                ModelTier;
  maxTurns:             number;
  systemPromptTemplate: string;
  toolPermissions:      ToolPermissions;
  subagents:            SubagentConfig[];
}

export interface SubSwarmCoordinatorConfig {
  kind:         'subSwarm';
  id:           string;
  failureMode?: 'continue' | 'abort';
  config:       SwarmConfig;
}

export type CoordinatorConfig = AgentCoordinatorConfig | SubSwarmCoordinatorConfig;

export interface TopologyOptions {
  debateRounds?:              number;
  debatePresetAgents?:        boolean;
  moaLayers?:                 number;
  moaPresetAggregator?:       boolean;
  majorityLoops?:             number;
  majorityPresetConsensus?:   boolean;
  sequentialDriftDetection?:  boolean;
  sequentialLoops?:           number;
  maxDirectorLoops?:          number;
  hierarchicalPresetAgents?:  boolean;
  roundRobinLoops?:           number;
  roundRobinPresetAgents?:    boolean;
  groupchatLoops?:            number;
  groupchatPresetAgents?:     boolean;
  groupchatSpeakerStrategy?:  GroupchatSpeakerStrategy;
  councilPresetAgents?:       boolean;
  agentRearrangeFlow?:        string;
  agentRearrangeLoops?:       number;
  agentRearrangePresetAgents?: boolean;
  graphWorkflowEdges?:        Array<[string, string]>;
  graphWorkflowLoops?:        number;
  graphWorkflowPresetAgents?: boolean;
  heavyLoops?:                number;
  heavyPresetAgents?:         boolean;
  plannerWorkerLoops?:        number;
  plannerWorkerPresetAgents?: boolean;
  failureMode?:               'continue' | 'abort';
}

export interface SwarmConfig {
  goal:             string;
  coordinators:     CoordinatorConfig[];
  topology:         SwarmTopology;
  topologyOptions:  TopologyOptions;
  globalTokenLimit: number;
  timeoutMs:        number;
  runtime?:         'native' | 'langgraph';
}

export interface SwarmPreset {
  id:          string;
  name:        string;
  description: string;
  category:    string;
  tags:        string[];
  config:      SwarmConfig;
}

export interface SwarmPresetRow extends SwarmPreset {
  is_builtin: 0 | 1;
  source:     string;
  version:    number;
  hidden:     0 | 1;
  created_at: number;
  updated_at: number;
}

export interface SwarmEvent {
  agent_id?:     string;
  type:          string;
  payload?:      unknown;
  created_at?:   number;
  seq?:          number;
}

export interface ValidationResult {
  ok:        boolean;
  errors?:   Array<{ path?: string[]; message: string }>;
  config?:   SwarmConfig;
}

/** Color tokens per topology — used in CSS as `var(--topo-<topology>)`. */
export const TOPOLOGY_COLORS: Record<SwarmTopology, string> = {
  concurrent:          '#00bcd4',
  sequential:          '#ff9800',
  'mixture-of-agents': '#9c27b0',
  'majority-voting':   '#f44336',
  'round-robin':       '#009688',
  'debate-with-judge': '#e91e63',
  'council-as-judge':  '#673ab7',
  hierarchical:        '#3f51b5',
  groupchat:           '#2196f3',
  'agent-rearrange':   '#4caf50',
  'graph-workflow':    '#8bc34a',
  'heavy-swarm':       '#cddc39',
  'planner-worker':    '#ffc107',
};

/** Per-topology default failureMode — matches CONTEXT §4 G3. */
export const TOPOLOGY_FAILURE_DEFAULTS: Record<SwarmTopology, 'continue' | 'abort'> = {
  concurrent:          'continue',
  'mixture-of-agents': 'continue',
  'majority-voting':   'continue',
  'council-as-judge':  'continue',
  'round-robin':       'continue',
  groupchat:           'continue',
  'planner-worker':    'continue',
  sequential:          'abort',
  hierarchical:        'abort',
  'agent-rearrange':   'abort',
  'graph-workflow':    'abort',
  'heavy-swarm':       'abort',
  'debate-with-judge': 'abort',
};

/** Display labels for topologies (German UI per Werkbank convention). */
export const TOPOLOGY_LABELS: Record<SwarmTopology, string> = {
  concurrent:          'Concurrent',
  sequential:          'Sequential',
  'mixture-of-agents': 'Mixture of Agents',
  'majority-voting':   'Majority Voting',
  'round-robin':       'Round-Robin',
  'debate-with-judge': 'Debate with Judge',
  'council-as-judge':  'Council as Judge',
  hierarchical:        'Hierarchical',
  groupchat:           'GroupChat',
  'agent-rearrange':   'Agent Rearrange',
  'graph-workflow':    'Graph Workflow',
  'heavy-swarm':       'Heavy Swarm',
  'planner-worker':    'Planner + Worker',
};

/** Short German descriptions per topology — shown in NewSwarmModal cards. */
export const TOPOLOGY_DESCRIPTIONS: Record<SwarmTopology, string> = {
  concurrent:          'Alle Agenten laufen gleichzeitig, Ergebnisse werden gesammelt.',
  sequential:          'Agenten führen nacheinander aus, Ausgabe fließt weiter.',
  'mixture-of-agents': 'Mehrere Experten parallel + ein Aggregator fasst zusammen.',
  'majority-voting':   'Unabhängige Antworten, Mehrheitsentscheid entscheidet.',
  'round-robin':       'Agenten rotieren reihum durch die Aufgabe.',
  'debate-with-judge': 'Zwei Agenten debattieren, ein Richter bewertet.',
  'council-as-judge':  'Mehrere Richter bewerten parallel und konsolidieren.',
  hierarchical:        'Director koordiniert Worker-Agenten hierarchisch.',
  groupchat:           'Freies Gespräch zwischen Agenten mit Moderator.',
  'agent-rearrange':   'Flexibler Flow per DSL — sequenziell und parallel gemischt.',
  'graph-workflow':    'Agenten als Knoten in einem gerichteten Graphen.',
  'heavy-swarm':       'Intensiver Mehrschicht-Prozess für komplexe Analysen.',
  'planner-worker':    'Planer entwirft den Plan, Worker führt ihn Schritt für Schritt aus.',
};

/** All valid topologies as an array (for selects). */
export const ALL_TOPOLOGIES: SwarmTopology[] = [
  'concurrent', 'sequential', 'mixture-of-agents', 'majority-voting',
  'round-robin', 'debate-with-judge', 'council-as-judge', 'hierarchical',
  'groupchat', 'agent-rearrange', 'graph-workflow', 'heavy-swarm',
  'planner-worker',
];

/** Default tool-permissions object — sane defaults for new coordinators. */
export const DEFAULT_TOOL_PERMISSIONS: ToolPermissions = {
  sendToPeer:      true,
  checkInbox:      true,
  readBlackboard:  true,
  writeBlackboard: true,
  listBlackboard:  true,
  reportProgress:  true,
  terminate:       true,
  spawnSubagents:  false,
};

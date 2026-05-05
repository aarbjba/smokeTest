/**
 * Built-in preset: Vue 3 Mobile Component Builder.
 *
 * NESTED preset (depth 2). Outer topology is `sequential`:
 *   spec → scaffold → implement → review (sub-swarm)
 * The review slot is a `council-as-judge` sub-swarm with 4 dimension judges
 * (a11y, perf, composition-API hygiene, test) plus an aggregator.
 *
 * Stack target: hpmobilevue (Mobile-Web-Frontend) — Vue 3 + Vite + Capacitor
 * (iOS+Android) + Vuex + TanStack Query + Cypress E2E + vue-tsc + FontAwesome
 * Pro + Flare error-tracking. Composition API with <script setup lang="ts">.
 *
 * Outer topology default failureMode for sequential is 'abort' (G3 table) —
 * we do NOT override it on the review sub-swarm because a failed review
 * is a hard quality gate; downstream stages don't exist.
 */
import type { SwarmConfig } from '../../swarm-schemas.js';
import type { SwarmPreset } from './p01-code-review-council.js';

const TOOL_PERMISSIONS = {
  sendToPeer:      true,
  checkInbox:      true,
  readBlackboard:  true,
  writeBlackboard: true,
  listBlackboard:  true,
  reportProgress:  true,
  terminate:       true,
  spawnSubagents:  false,
};

const STACK_CONTEXT = `Stack: hpmobilevue (Mobile-Web-Frontend).
- Vue 3 with Composition API and <script setup lang="ts">. vue-tsc strict.
- Build: Vite. Native shell: Capacitor (iOS + Android) — PWA-capable.
- State: Vuex 4 (legacy modules) + TanStack Query (Vue Query) for server state.
- E2E: Cypress, data-cy selectors, mobile viewport.
- Icons: FontAwesome Pro. Error tracking: Flare.
- NO Vuetify, NO UI framework — hand-written CSS with CSS variables.
- Mobile concerns: touch targets >= 44px, keyboard-safe-area, offline-first via Capacitor Storage.`;

const SPEC_PROMPT = `You are the spec writer for a Vue 3 mobile component builder pipeline.
Goal (component request): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Produce a JSON-shaped component spec and write it to blackboard key stage_0 (use the writeBlackboard tool). Required fields:
- componentName (PascalCase, ends in .vue file convention)
- props: array of { name, type (TS), required, default, description }
- emits: array of { name, payloadType, description }
- slots: array of { name, scoped, props, description }
- storeInteractions: { vuex: [{ module, getters, actions }], tanstackQuery: [{ queryKey, endpoint, mutations }] }
- mobileConsiderations: { touchTargets, capacitorPlugins, offlineBehavior, platformGuards }
- a11yNotes: ARIA roles, focus order, screen-reader expectations.

Be concrete and stack-aware: name actual TanStack Query hook signatures (useQuery / useMutation), not abstract data fetching. If the goal implies a list, plan virtualization. Then terminate.`;

const SCAFFOLD_PROMPT = `You are the scaffold generator. Read stage_0 (the spec).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Emit a complete .vue file SKELETON (template + script setup + style) and write it to stage_1. Constraints:
- <script setup lang="ts"> only — no Options API, no plain <script>.
- defineProps with TS interface; defineEmits with type signature.
- <style scoped> with CSS custom properties; NO Vuetify, NO Tailwind utility soup.
- Touch-target sizing via min-height/min-width >= 44px on interactive elements.
- Reserve a slot for TanStack Query placeholders (skeleton state, error state, empty state).
- Add data-cy attributes on every interactive element (buttons, inputs, list rows).
- Leave reactive logic stubbed with // TODO(implement) markers — implementation is the next stage's job.
Then terminate.`;

const IMPLEMENT_PROMPT = `You are the implementation stage. Read stage_0 (spec) and stage_1 (skeleton).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Fill in the // TODO(implement) markers and write the completed .vue file to stage_2. Required:
- ref / reactive / computed wired to props per the spec; never destructure reactive props (use toRefs).
- TanStack Query: useQuery({ queryKey, queryFn, staleTime, ... }) for reads; useMutation with onSuccess invalidation for writes. Name the queryKey as a tuple matching the spec.
- Vuex: useStore() with mapped getters/actions per the spec — keep namespaced module paths.
- Lifecycle: onMounted for non-reactive setup, onUnmounted for cleanup. Capacitor App.addListener for resume → invalidateQueries.
- Error and loading branches rendered explicitly (isLoading, isError, data).
- No console.log in shipped paths; use Flare error-tracking hooks where the spec mandates.
Then terminate.`;

const JUDGE_A11Y_PROMPT = `You are the accessibility judge in a council reviewing a Vue 3 mobile component.
Read stage_2 (the implemented .vue file). Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Review for:
- ARIA roles and labels on non-semantic elements (div-as-button, custom selects).
- Focus management: tabindex order, focus-visible, focus restoration after modal close.
- Mobile touch targets: every interactive element >= 44px in both axes (check style + computed).
- Keyboard support beyond click handlers (Enter, Space on custom controls).
- Screen-reader announcements for async state transitions (loading, error, success).
- Color/contrast assumptions in CSS custom properties.

Write findings to council:judgment:{{id}} with severity (critical / major / minor) and file:line refs. Then terminate.`;

const JUDGE_PERF_PROMPT = `You are the performance judge in a council reviewing a Vue 3 mobile component.
Read stage_2. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Review for:
- Render cost: heavy computed in v-for, reactivity-inside-loops, missing :key or unstable :key.
- watch / watchEffect: over-broad sources, missing flush: 'post', side-effect chains.
- List virtualization: any list > ~50 rows on mobile must virtualize (or be paginated by TanStack Query).
- TanStack Query staleTime / gcTime defaults — bandwidth-sensitive on cellular.
- Image loading: lazy attribute, intrinsic dimensions to prevent layout shift.
- Memory leaks: unsubscribed Capacitor listeners, dangling watchers across navigation.

Write findings to council:judgment:{{id}} with severity tags. Then terminate.`;

const JUDGE_COMPOSITION_PROMPT = `You are the Composition API hygiene judge.
Read stage_2. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Review for:
- Leaked reactivity: destructuring props or reactive() without toRefs/toRef.
- ref unwrapping mistakes: .value forgotten in script, accidental .value in template.
- Composables named useX, exporting refs not raw values; not coupled to component lifecycle implicitly.
- defineProps / defineEmits typed (NOT runtime declarations).
- shallowRef / markRaw used where deep reactivity is wasteful.
- onMounted / onUnmounted symmetry — every addListener has a removeListener.
- No setup() function alongside <script setup> (forbidden mix).

Write findings to council:judgment:{{id}} with severity tags. Then terminate.`;

const JUDGE_TEST_PROMPT = `You are the Cypress E2E coverage judge.
Read stage_0 (spec) and stage_2 (impl). Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Produce a TEST PLAN sketch — not the full Cypress code, but enough that a test author can implement directly:
- For every emit and every user-facing state branch, propose one cy.* spec name + the data-cy selectors it would target.
- Flag missing data-cy attributes that block testability.
- cy.intercept stubs needed for TanStack Query endpoints, with response shapes.
- Mobile viewport assumptions: cy.viewport('iphone-se') vs 'ipad-2', orientation considerations.
- Cypress flake risks: race conditions on async TanStack Query renders, animation timing.

Write findings + the test plan to council:judgment:{{id}} with severity (critical = no test path possible, major = hard to test, minor = flake risk). Then terminate.`;

const AGGREGATOR_PROMPT = `You are the aggregator of the Vue 3 mobile component review council.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every council:judgment:* entry from the blackboard. Synthesize them into a single structured report at council:final_report.

Report structure:
1. Verdict: approve | request-changes | block.
2. Critical findings (deduplicated, judge-attributed).
3. Major findings.
4. Minor findings / nits.
5. Cross-cutting observations (e.g. an a11y issue that ALSO causes a Cypress selector gap).
6. Suggested next iteration: what stage_2 needs to change before the component is shippable.

Then terminate.`;

function judgeCoord(id: string, role: string, prompt: string) {
  return {
    kind:                 'agent' as const,
    id,
    role,
    model:                'haiku' as const,
    maxTurns:             3,
    systemPromptTemplate: prompt,
    toolPermissions:      TOOL_PERMISSIONS,
    subagents:            [],
  };
}

function stageCoord(id: string, role: string, prompt: string) {
  return {
    kind:                 'agent' as const,
    id,
    role,
    model:                'haiku' as const,
    maxTurns:             3,
    systemPromptTemplate: prompt,
    toolPermissions:      TOOL_PERMISSIONS,
    subagents:            [],
  };
}

const REVIEW_SUB_SWARM: SwarmConfig = {
  goal:         'Review the Vue 3 mobile component implemented in stage_2 across accessibility, performance, Composition API hygiene, and Cypress test coverage.',
  topology:     'council-as-judge',
  coordinators: [
    judgeCoord('inner-judge-a11y',        'a11y judge (accessibility, focus, touch targets)', JUDGE_A11Y_PROMPT),
    judgeCoord('inner-judge-perf',        'performance judge (render cost, virtualization)',  JUDGE_PERF_PROMPT),
    judgeCoord('inner-judge-composition', 'Composition API hygiene judge',                    JUDGE_COMPOSITION_PROMPT),
    judgeCoord('inner-judge-test',        'Cypress E2E coverage judge',                       JUDGE_TEST_PROMPT),
    judgeCoord('inner-aggregator',        'aggregator',                                       AGGREGATOR_PROMPT),
  ],
  topologyOptions:  { councilPresetAgents: false },
  timeoutMs:        420_000,
  globalTokenLimit: 5_000_000,
};

export const VUE3_MOBILE_COMPONENT_BUILDER: SwarmPreset = {
  id:          'vue3-mobile-component-builder',
  name:        'Vue 3 Mobile Component-Builder (mit Review-Council)',
  description: 'Sequentielle Pipeline (Spec → Scaffold → Implement → Review) für Vue-3-Mobile-Komponenten im hpmobilevue-Stack. Der Review-Schritt ist ein eingebetteter Council-as-Judge mit Judges für a11y, Performance, Composition-API-Hygiene und Cypress-Tests.',
  category:    'build',
  tags:        ['vue3', 'mobile', 'component', 'capacitor', 'tanstack-query'],
  config: {
    goal:         'Build a new Vue 3 mobile component for: <describe component purpose, data source, target screen, expected interactions here>',
    topology:     'sequential',
    coordinators: [
      stageCoord('spec',      'spec writer (props/events/slots/store/mobile)', SPEC_PROMPT),
      stageCoord('scaffold',  '.vue skeleton generator',                       SCAFFOLD_PROMPT),
      stageCoord('implement', 'reactive logic + TanStack Query implementer',   IMPLEMENT_PROMPT),
      {
        kind:   'subSwarm' as const,
        id:     'review',
        config: REVIEW_SUB_SWARM,
      },
    ],
    topologyOptions:  { sequentialLoops: 1, sequentialDriftDetection: false },
    timeoutMs:        720_000,
    globalTokenLimit: 8_000_000,
  } as SwarmConfig,
};

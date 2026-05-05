/**
 * Built-in swarm presets — registered in code, mirrored to DB on init.
 *
 * Wave 5 / T5.1 ships the four FLAT (non-nested) presets. Nested presets
 * (#2, #3, #4, #5, #6, #10, #11, #12 from the §2.5 stack matrix) land
 * after the schema gains the `kind: 'agent' | 'subSwarm'` discriminator
 * in T1.1.
 */
import { CODE_REVIEW_COUNCIL }     from './p01-code-review-council.js';
import { SYNC_KONFLIKT_STRATEGIE } from './p07-sync-konflikt-strategie.js';
import { BUG_TRIAGE }              from './p08-bug-triage.js';
import { TEST_GENERATOR }          from './p09-test-generator.js';

export const BUILTIN_PRESETS = [
  CODE_REVIEW_COUNCIL,
  SYNC_KONFLIKT_STRATEGIE,
  BUG_TRIAGE,
  TEST_GENERATOR,
];

export type { SwarmPreset } from './p01-code-review-council.js';

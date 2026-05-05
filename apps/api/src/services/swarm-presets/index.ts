/**
 * Built-in swarm presets — registered in code, mirrored to DB on init.
 *
 * Wave 5 / T5.1 ships the four FLAT (non-nested) presets. Nested presets
 * (#2, #3, #4, #5, #6, #10, #11, #12 from the §2.5 stack matrix) land
 * after the schema gains the `kind: 'agent' | 'subSwarm'` discriminator
 * in T1.1.
 */
import { CODE_REVIEW_COUNCIL }         from './p01-code-review-council.js';
import { CSHARP_SYNC_WORKER_BUILDER }  from './p05-csharp-sync-worker-builder.js';
import { SYNC_KONFLIKT_STRATEGIE }     from './p07-sync-konflikt-strategie.js';
import { BUG_TRIAGE }                  from './p08-bug-triage.js';
import { TEST_GENERATOR }              from './p09-test-generator.js';
import { DEEP_DIVE_DEBUG }             from './p10-deep-dive-debug.js';
import { PHP_LARAVEL_UPGRADE_PLANNER } from './p12-php-laravel-upgrade-planner.js';

export const BUILTIN_PRESETS = [
  CODE_REVIEW_COUNCIL,
  CSHARP_SYNC_WORKER_BUILDER,
  SYNC_KONFLIKT_STRATEGIE,
  BUG_TRIAGE,
  TEST_GENERATOR,
  DEEP_DIVE_DEBUG,
  PHP_LARAVEL_UPGRADE_PLANNER,
];

export type { SwarmPreset } from './p01-code-review-council.js';

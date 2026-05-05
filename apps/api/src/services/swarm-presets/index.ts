/**
 * Built-in swarm presets — registered in code, mirrored to DB on init.
 *
 * Wave 5 / T5.1 ships the four FLAT (non-nested) presets.
 * Wave 5 / T5.2 ships the six SINGLE-LEVEL-NESTED presets (#2-#5, #10, #12).
 * Wave 5 / T5.3 ships the two TWO-LEVEL-NESTED presets (#6 full-stack, #11 doc-gen).
 */
import { CODE_REVIEW_COUNCIL }              from './p01-code-review-council.js';
import { VUE3_MOBILE_COMPONENT_BUILDER }    from './p02-vue3-mobile-component-builder.js';
import { LARAVEL_PHP74_ENDPOINT_BUILDER }   from './p03-laravel-php74-endpoint-builder.js';
import { VBNET_KARTHAGO_SERVICE_BUILDER }   from './p04-vbnet-karthago-service-builder.js';
import { CSHARP_SYNC_WORKER_BUILDER }       from './p05-csharp-sync-worker-builder.js';
import { FULLSTACK_MOBILE_FEATURE }         from './p06-fullstack-mobile-feature.js';
import { SYNC_KONFLIKT_STRATEGIE }          from './p07-sync-konflikt-strategie.js';
import { BUG_TRIAGE }                       from './p08-bug-triage.js';
import { TEST_GENERATOR }                   from './p09-test-generator.js';
import { DEEP_DIVE_DEBUG }                  from './p10-deep-dive-debug.js';
import { DOC_GENERATOR }                    from './p11-doc-generator.js';
import { PHP_LARAVEL_UPGRADE_PLANNER }      from './p12-php-laravel-upgrade-planner.js';

export const BUILTIN_PRESETS = [
  CODE_REVIEW_COUNCIL,
  VUE3_MOBILE_COMPONENT_BUILDER,
  LARAVEL_PHP74_ENDPOINT_BUILDER,
  VBNET_KARTHAGO_SERVICE_BUILDER,
  CSHARP_SYNC_WORKER_BUILDER,
  FULLSTACK_MOBILE_FEATURE,
  SYNC_KONFLIKT_STRATEGIE,
  BUG_TRIAGE,
  TEST_GENERATOR,
  DEEP_DIVE_DEBUG,
  DOC_GENERATOR,
  PHP_LARAVEL_UPGRADE_PLANNER,
];

export type { SwarmPreset } from './p01-code-review-council.js';

/**
 * Side-effect registry loader. Importing this module pulls every topology
 * factory into the registry exposed by `./index.ts`. Kept separate from
 * `index.ts` to avoid a TDZ-trap circular import (factories depend on the
 * registry; the registry must finish initialising before they call
 * `registerFactory`).
 *
 * Add new factories here as they land. Order is irrelevant.
 */
import './concurrent.js';
import './sequential.js';
import './mixture-of-agents.js';
import './majority-voting.js';
import './round-robin.js';

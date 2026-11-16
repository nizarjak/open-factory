/**
 * Single import point for the shared domain types. Nothing is redefined here:
 * the control plane's `src/core/types.ts` is the source of truth.
 */
export type * from '../../src/core/types';
export { STAGES, ACTIVE_RUN_STATES, CORRECTNESS_SCORER } from '../../src/core/types';

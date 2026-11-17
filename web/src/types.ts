/**
 * Single import point for the API's wire types. Nothing is redefined here: the
 * control plane's `src/api/types.ts` is the contract (Warp Platform API shapes
 * plus this project's App API), and the web app reads exactly those bodies.
 */
export type * from '../../src/api/types';
export { STAGES, ACTIVE_RUN_STATES, WORKING_RUN_STATES } from '../../src/api/types';

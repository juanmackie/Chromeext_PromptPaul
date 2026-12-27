/**
 * @fileoverview Public interface for the Act capability.
 * @module act
 */
export * from './ActLimits.js';
export * from './ActExecution.js';
export * from './ActOutcome.js';
export * from './ActPlanner.js';
export * from './ActProcedure.js';
export * from './ActProcedureReplay.js';
export * from './ActScrollState.js';
export * from './ActTools.js';
export * from './ActWorkingMemory.js';
export * from './PageTaskMemory.js';
export * from './PageFrameSnapshots.js';
export * from './PageFrameCoordinator.js';
export { clearScrollStall } from './ActLoopGuards.js';

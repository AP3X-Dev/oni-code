/**
 * S11 — task-tracking module barrel.
 */

export {
  TaskValidationError,
  applyUpdate,
  diffForUpdate,
  isNoop,
  isTerminal,
  normalizeCreateArgs,
  validateTransition,
} from "./task-record.js";
export { reconstructTaskState } from "./reconstruct.js";
export {
  parsePlanSteps,
  createTasksFromPlanSteps,
} from "./plan-bridge.js";

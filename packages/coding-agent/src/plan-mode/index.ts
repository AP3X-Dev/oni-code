/**
 * S10 — plan-mode barrel. Re-exports the file I/O helpers, rollback logic,
 * and type aliases consumers need without pulling the whole runtime in.
 */
export {
  writePlanFile,
  readPlanFile,
  updatePlanFileStatus,
  defaultPlanBody,
} from "./plan-file.js";
export type { PlanFileContents } from "./plan-file.js";
export { rollbackPlan } from "./rollback.js";
export type { PlanRollbackDeps } from "./rollback.js";

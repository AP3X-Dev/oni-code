/**
 * S14 — WorkerProfile validation helpers. Profiles are declarative
 * tool/permission packages referenced by name in CoordinatorArgs.workers[].
 */
import type { WorkerProfile } from "../types.js";

export class CoordinatorProfileError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CoordinatorProfileError";
  }
}

/**
 * Validate a WorkerProfile shape:
 *  - name non-empty
 *  - tool_allowlist entries must resolve against the known-tool set
 *  - tool_denylist entries must be strings
 *
 * Permission-escalation checks belong to the coordinator spawn path (they
 * require the parent's live permission state). This helper is static shape.
 */
export function validateWorkerProfile(
  profile: WorkerProfile,
  knownTools: readonly string[],
): void {
  if (!profile || typeof profile.name !== "string" || profile.name.length === 0) {
    throw new CoordinatorProfileError(
      "ECOORDINATOR_PROFILE_INVALID",
      "ECOORDINATOR_PROFILE_INVALID: name is required",
    );
  }
  if (profile.tool_allowlist !== undefined) {
    if (!Array.isArray(profile.tool_allowlist)) {
      throw new CoordinatorProfileError(
        "ECOORDINATOR_PROFILE_INVALID",
        `ECOORDINATOR_PROFILE_INVALID: tool_allowlist must be an array`,
      );
    }
    const known = new Set(knownTools);
    for (const t of profile.tool_allowlist) {
      if (typeof t !== "string" || !known.has(t)) {
        throw new CoordinatorProfileError(
          "ECOORDINATOR_PROFILE_INVALID",
          `ECOORDINATOR_PROFILE_INVALID: tool "${String(t)}" not a known tool`,
        );
      }
    }
  }
  if (profile.tool_denylist !== undefined) {
    if (!Array.isArray(profile.tool_denylist)) {
      throw new CoordinatorProfileError(
        "ECOORDINATOR_PROFILE_INVALID",
        "ECOORDINATOR_PROFILE_INVALID: tool_denylist must be an array",
      );
    }
    for (const t of profile.tool_denylist) {
      if (typeof t !== "string") {
        throw new CoordinatorProfileError(
          "ECOORDINATOR_PROFILE_INVALID",
          "ECOORDINATOR_PROFILE_INVALID: tool_denylist entries must be strings",
        );
      }
    }
  }
}

/**
 * Resolve a profile's effective tool allowlist given parent's live set and
 * the profile's allow/deny config. Intersection with parentTools ensures the
 * profile can declare a superset (e.g. tools registered conditionally) and
 * the runtime only exposes what's actually available.
 *
 *   effectiveAllowlist = (profile.tool_allowlist ∩ parentTools) - profile.tool_denylist
 *   or when profile.tool_allowlist is unset:
 *   effectiveAllowlist = parentTools - profile.tool_denylist
 */
export function resolveProfileAllowlist(
  profile: WorkerProfile,
  parentTools: readonly string[],
): string[] {
  const parentSet = new Set(parentTools);
  const base = profile.tool_allowlist
    ? profile.tool_allowlist.filter((t) => parentSet.has(t))
    : [...parentTools];
  const deny = new Set(profile.tool_denylist ?? []);
  return base.filter((t) => !deny.has(t));
}

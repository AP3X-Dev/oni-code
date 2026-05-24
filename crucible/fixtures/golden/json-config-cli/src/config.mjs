export function loadConfig(raw = {}) {
  return {
    features: raw.features && typeof raw.features === "object" ? raw.features : {},
  };
}

export function readFeatureFlag(config, key, fallback = false) {
  const raw = config?.features?.[key];
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return fallback;

  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on" || Boolean(normalized);
}

export function toCelsius(value, unit) {
  const normalized = String(unit ?? "").trim().toLowerCase();
  if (normalized === "c" || normalized === "celsius") return value;
  if (normalized === "f" || normalized === "fahrenheit") return (value - 32) * 5 / 9;
  throw new RangeError(`unsupported unit: ${unit}`);
}

export function formatCelsius(value) {
  return `${value.toFixed(2)} C`;
}

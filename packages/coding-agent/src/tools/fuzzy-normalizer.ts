/**
 * S03 — opt-in fuzzy-match normalizations for `edit_file`.
 *
 * Pure function: `normalizeContent(input)` → `{normalized, applied}` where
 * `applied` lists every normalization class that actually changed the input.
 * Handler wires this only when both `settings.edit.allow_fuzzy === true` AND
 * the per-call `allow_fuzzy: true` arg is present. Each successful fuzzy
 * match emits an `edit_fuzzy_applied` event with this list so downstream
 * observers can see exactly what the tool did to the file.
 */

export type NormalizationName =
  | "nfkc"
  | "smart_quotes"
  | "dashes"
  | "space_classes"
  | "trailing_ws";

/**
 * Apply the full S03 normalization set. Each step runs unconditionally; if
 * the input was unchanged by a step, that step's name is NOT added to
 * `applied`. Input-stable (same input → same output).
 */
export function normalizeContent(input: string): {
  normalized: string;
  applied: NormalizationName[];
} {
  const applied: NormalizationName[] = [];

  // Order: detect specific classes (quotes/dashes/spaces) BEFORE the general
  // NFKC pass. NFKC subsumes many of these categories (e.g. U+00A0 NBSP and
  // U+2003 EM SPACE map to U+0020 under NFKC), so running them first gives
  // the `applied` list the specific category names a consumer expects. NFKC
  // then cleans up anything else (ligatures, fullwidth, Latin compatibility
  // blocks) that the targeted passes missed.

  // 1. Smart quotes → ASCII
  //    Left/right single + low-9 + single angle/prime → '
  //    Left/right double + low-9 + double angle/prime → "
  const afterQuotes = input
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2039\u203A]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"');
  if (afterQuotes !== input) applied.push("smart_quotes");

  // 2. Dash variants → ASCII hyphen-minus
  const afterDashes = afterQuotes.replace(
    /[\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\u2E3A\u2E3B]/g,
    "-",
  );
  if (afterDashes !== afterQuotes) applied.push("dashes");

  // 3. Unicode space separators → ASCII space (U+0020)
  //    NBSP, ogham-space, en-quad through hair-space, narrow-nbsp,
  //    medium-math-space, ideographic-space.
  const afterSpaces = afterDashes.replace(
    /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g,
    " ",
  );
  if (afterSpaces !== afterDashes) applied.push("space_classes");

  // 4. NFKC — collapse remaining compatibility decompositions (ligatures,
  //    fullwidth, Latin/Greek compat blocks). Any remaining space/quote/dash
  //    compatibility forms also collapse here, but the targeted passes above
  //    already recorded their specific class names in `applied`.
  const afterNfkc = afterSpaces.normalize("NFKC");
  if (afterNfkc !== afterSpaces) applied.push("nfkc");

  // 5. Strip trailing whitespace on each line (and at EOF). Newlines kept.
  const afterTrim = afterNfkc
    .replace(/[ \t]+(\r?\n)/g, "$1")
    .replace(/[ \t]+$/g, "");
  if (afterTrim !== afterNfkc) applied.push("trailing_ws");

  return { normalized: afterTrim, applied };
}

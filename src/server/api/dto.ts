/**
 * Row → JSON DTO. One rule for every table: snake_case columns become camelCase keys, and a
 * `<name>_json` column is parsed and exposed as `<name>` (e.g. `card_json` → `card`,
 * `depends_on_json` → `dependsOn`). Everything else is passed through unchanged.
 */
const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

export function dto(row: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith("_json")) out[camel(k.slice(0, -5))] = typeof v === "string" ? safeParse(v) : (v ?? null);
    else out[camel(k)] = v;
  }
  return out;
}

/** JSON.parse that yields null on malformed text. */
export function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

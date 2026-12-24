/** Canonical JSON and a content hash, so the same input always gives byte-identical reports and identifiers. */

/** JSON with object keys sorted at every level; undefined values are dropped, as JSON.stringify does. */
export function canonicalJson(v: unknown, indent?: number): string {
  return JSON.stringify(sortKeys(v), null, indent);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .filter((k) => o[k] !== undefined)
        .map((k) => [k, sortKeys(o[k])]),
    );
  }
  if (typeof v === "number" && !Number.isFinite(v)) return null; // NaN / Infinity are not JSON
  return v;
}

/**
 * 64-bit FNV-1a over the UTF-8 bytes of a string, as 16 hex digits. An identifier for "same content", not a
 * cryptographic hash (nothing here is secret or adversarial); it is synchronous and identical in every runtime.
 */
export function contentHash(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of bytes) h = ((h ^ BigInt(b)) * prime) & mask;
  return h.toString(16).padStart(16, "0");
}

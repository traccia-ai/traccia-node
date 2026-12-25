/** JSON for values `JSON.stringify` throws on (BigInt, cycles); encodable values keep the same bytes. */

/** How many containers deep a value is read, counting the outer one; deeper ones are cut off. */
export const MAX_DEPTH = 32;

/** An object literal or Object.create(null) from this realm; another realm's literal is not one. */
export function isOwnRealmPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v) as object | null;
  return proto === Object.prototype || proto === null;
}

function ctorName(v: object): string {
  try {
    const proto = Object.getPrototypeOf(v) as { constructor?: { name?: string } } | null;
    return proto?.constructor?.name || 'Object';
  } catch {
    return 'Object';
  }
}

/** `JSON.stringify` that never throws: a BigInt becomes a digit string, a cycle `"[Circular]"`. */
export function safeStringify(value: unknown): string | undefined {
  const ancestors: unknown[] = [];
  try {
    return JSON.stringify(value, function (this: unknown, _key: string, val: unknown) {
      if (typeof val === 'bigint') return val.toString();
      if (val === null || typeof val !== 'object') return val;
      // `this` is the object holding `val`: drop the ancestors we have left.
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(val)) return '[Circular]';
      ancestors.push(val);
      return val;
    });
  } catch {
    return '"[unserializable]"'; // e.g. a throwing getter or toJSON
  }
}

/** A check's input axios can send: itself if it encodes, else BigInts, cycles and unencodable objects replaced. */
export function jsonSafe(value: unknown): unknown {
  try {
    JSON.stringify(value);
    return value;
  } catch {
    return sanitize(value, [], 0);
  }
}

function sanitize(v: unknown, ancestors: object[], depth: number): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v === null || typeof v !== 'object') return v; // JSON.stringify drops functions/symbols
  if (ancestors.includes(v)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '<…>';
  try {
    const hasToJSON = typeof (v as { toJSON?: unknown }).toJSON === 'function';
    if (!hasToJSON && (Array.isArray(v) || isOwnRealmPlainObject(v))) {
      ancestors.push(v);
      try {
        if (Array.isArray(v)) return v.map((x) => sanitize(x, ancestors, depth + 1));
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v)) {
          // defineProperty: an own "__proto__" stays a plain key
          Object.defineProperty(out, k, {
            value: sanitize(v[k], ancestors, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      } finally {
        ancestors.pop();
      }
    }
    JSON.stringify(v); // a Date, or another object with a working JSON form
    return v;
  } catch {
    return `<${ctorName(v)}>`;
  }
}

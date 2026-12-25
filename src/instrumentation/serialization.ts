/**
 * Argument serialization and redaction utilities for instrumentation.
 * Redacts on separate cloned representations without mutating inputs, supports
 * positional, named-parameter, and property-key redaction, and fails closed.
 */

interface JsonSerializable {
    toJSON(): unknown;
}

interface ResolvedParamInfo {
    names: (string | null)[];
    restName: string | null;
    restStartIndex: number;
}

const IDENT_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u;
const POSITIONAL_RE = /^(?:arg)?\d+$/;

const MAX_TRAVERSAL_DEPTH = 16;
const MAX_TRAVERSAL_NODES = 500;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 100;

interface TraversalBudget {
    remaining: number;
}

const paramInfoCache = new WeakMap<object, ResolvedParamInfo | null>();

function hasToJsonMethod(obj: unknown): obj is JsonSerializable {
    return Boolean(obj && typeof obj === 'object' && typeof (obj as Partial<JsonSerializable>).toJSON === 'function');
}

function skipStringOrComment(src: string, idx: number): { next: number; isComment: boolean } {
    const ch = src[idx];
    if (ch === "'" || ch === '"') {
        idx++;
        while (idx < src.length) {
            if (src[idx] === '\\') idx += 2;
            else if (src[idx] === ch) return { next: idx + 1, isComment: false };
            else idx++;
        }
        return { next: src.length, isComment: false };
    }
    if (ch === '`') {
        idx++;
        while (idx < src.length) {
            if (src[idx] === '\\') idx += 2;
            else if (src[idx] === '`') return { next: idx + 1, isComment: false };
            else if (src[idx] === '$' && src[idx + 1] === '{') {
                idx = skipDelimited(src, idx + 1, '{', '}', false);
            } else {
                idx++;
            }
        }
        return { next: src.length, isComment: false };
    }
    if (ch === '/' && src[idx + 1] === '/') {
        idx += 2;
        while (idx < src.length && src[idx] !== '\n' && src[idx] !== '\r') idx++;
        return { next: idx, isComment: true };
    }
    if (ch === '/' && src[idx + 1] === '*') {
        const close = src.indexOf('*/', idx + 2);
        return { next: close === -1 ? src.length : close + 2, isComment: true };
    }
    return { next: idx, isComment: false };
}

function skipDelimited(src: string, idx: number, open: string, close: string, failIfUnclosed = true): number {
    if (src[idx] !== open) return -1;
    let depth = 0;
    while (idx < src.length) {
        const skipped = skipStringOrComment(src, idx);
        if (skipped.next > idx) {
            idx = skipped.next;
            continue;
        }
        if (src[idx] === open) depth++;
        else if (src[idx] === close && --depth === 0) return idx + 1;
        idx++;
    }
    return failIfUnclosed ? -1 : src.length;
}

function skipWsAndComments(src: string, idx: number): number {
    while (idx < src.length) {
        if (/\s/.test(src[idx])) {
            idx++;
        } else {
            const skipped = skipStringOrComment(src, idx);
            if (skipped.isComment && skipped.next > idx) idx = skipped.next;
            else break;
        }
    }
    return idx;
}

function scanTopLevel(src: string, mode: 'strip' | 'split' | 'equals'): string[] | number | string {
    const parts: string[] = [];
    let stripped = '';
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let start = 0;
    let idx = 0;

    while (idx < src.length) {
        const skipped = skipStringOrComment(src, idx);
        if (skipped.next > idx) {
            if (mode === 'strip') stripped += skipped.isComment ? ' ' : src.slice(idx, skipped.next);
            idx = skipped.next;
            continue;
        }
        const ch = src[idx];
        if (ch === '(') paren++;
        else if (ch === ')') paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket--;
        else if (ch === '{') brace++;
        else if (ch === '}') brace--;
        else if (paren === 0 && bracket === 0 && brace === 0) {
            if (mode === 'split' && ch === ',') {
                parts.push(src.slice(start, idx));
                start = idx + 1;
            } else if (mode === 'equals' && ch === '=' && src[idx + 1] !== '>') {
                return idx;
            }
        }
        if (mode === 'strip') stripped += ch;
        idx++;
    }

    if (mode === 'strip') return stripped;
    if (mode === 'equals') return -1;
    parts.push(src.slice(start));
    return parts;
}

function isSimpleObjectDestructuring(pattern: string): boolean {
    const inner = pattern.slice(1, -1).trim();
    if (!inner) return true;
    const entries = scanTopLevel(inner, 'split') as string[];
    for (let i = 0; i < entries.length; i++) {
        const cleaned = (scanTopLevel(entries[i], 'strip') as string).trim();
        if (!cleaned) {
            if (i === entries.length - 1) break;
            return false;
        }
        if (cleaned.startsWith('...')) return false;
        const eq = scanTopLevel(cleaned, 'equals') as number;
        const lhs = (eq === -1 ? cleaned : cleaned.slice(0, eq)).trim();
        if (!IDENT_RE.test(lhs)) return false;
    }
    return true;
}

function readIdent(src: string, idx: number): { name: string; next: number } | null {
    const match = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/u.exec(src.slice(idx));
    return match ? { name: match[0], next: idx + match[0].length } : null;
}

function skipPropertyName(src: string, idx: number): number {
    if (src[idx] === '[') return skipDelimited(src, idx, '[', ']');
    if (src[idx] === "'" || src[idx] === '"') return skipStringOrComment(src, idx).next;
    if (idx < src.length && /^\d/.test(src[idx])) {
        const m = /^\d[\w.]*/.exec(src.slice(idx));
        return m ? idx + m[0].length : -1;
    }
    const id = readIdent(src, src[idx] === '#' ? idx + 1 : idx);
    return id ? id.next : -1;
}

function computeParameterInfo(fn: object): ResolvedParamInfo | null {
    let src: string;
    try {
        src = String((Function.prototype as { toString: (this: unknown) => string }).toString.call(fn));
    } catch {
        return null;
    }

    let pos = skipWsAndComments(src, 0);
    const first = readIdent(src, pos);
    if (first?.name === 'class') return null;
    if (first?.name === 'async') {
        const afterAsync = skipWsAndComments(src, first.next);
        if (src.startsWith('=>', afterAsync)) {
            return { names: ['async'], restName: null, restStartIndex: Infinity };
        }
        pos = afterAsync;
    }

    if (src[pos] !== '(') {
        const kw = readIdent(src, pos);
        if (kw?.name === 'function') {
            pos = skipWsAndComments(src, kw.next);
            if (src[pos] === '*') pos = skipWsAndComments(src, pos + 1);
            const fnName = readIdent(src, pos);
            if (fnName) pos = skipWsAndComments(src, fnName.next);
        } else {
            if (src[pos] === '*') pos = skipWsAndComments(src, pos + 1);
            const ident = src[pos] !== '[' && src[pos] !== "'" && src[pos] !== '"' ? readIdent(src, pos) : null;
            if (ident) {
                const afterIdent = skipWsAndComments(src, ident.next);
                if (src.startsWith('=>', afterIdent)) {
                    return { names: [ident.name], restName: null, restStartIndex: Infinity };
                }
                if ((ident.name === 'get' || ident.name === 'set') && src[afterIdent] !== '(') {
                    const endProp = skipPropertyName(src, afterIdent);
                    if (endProp === -1) return null;
                    pos = skipWsAndComments(src, endProp);
                } else {
                    pos = afterIdent;
                }
            } else {
                const endProp = skipPropertyName(src, pos);
                if (endProp === -1) return null;
                pos = skipWsAndComments(src, endProp);
            }
        }
    }

    if (src[pos] !== '(') return null;
    const afterParen = skipDelimited(src, pos, '(', ')');
    if (afterParen === -1) return null;

    const bodyStart = skipWsAndComments(src, afterParen);
    if (!src.startsWith('=>', bodyStart) && src[bodyStart] !== '{') return null;
    if (src[bodyStart] === '{' && /^\{\s*\[native code\]\s*\}/.test(src.slice(bodyStart))) return null;

    const paramsRaw = src.slice(pos + 1, afterParen - 1);
    if (!paramsRaw.trim()) return { names: [], restName: null, restStartIndex: Infinity };

    const chunks = scanTopLevel(paramsRaw, 'split') as string[];
    const names: (string | null)[] = [];
    let restName: string | null = null;
    let restStartIndex = Infinity;

    for (let i = 0; i < chunks.length; i++) {
        const cleaned = (scanTopLevel(chunks[i], 'strip') as string).trim();
        if (!cleaned) {
            if (i === chunks.length - 1) break;
            return null;
        }
        const eq = scanTopLevel(cleaned, 'equals') as number;
        let pattern = (eq === -1 ? cleaned : cleaned.slice(0, eq)).trim();
        const isRest = pattern.startsWith('...');
        if (isRest) pattern = pattern.slice(3).trim();

        if (IDENT_RE.test(pattern)) {
            if (isRest) {
                restName = pattern;
                restStartIndex = names.length;
                break;
            }
            names.push(pattern);
        } else if (!isRest && pattern.startsWith('{') && pattern.endsWith('}') && isSimpleObjectDestructuring(pattern)) {
            names.push(null);
        } else {
            return null;
        }
    }

    return { names, restName, restStartIndex };
}

function resolveParameterInfo(fn: unknown): ResolvedParamInfo | null {
    if (typeof fn !== 'function') return null;
    if (paramInfoCache.has(fn)) {
        return paramInfoCache.get(fn) ?? null;
    }
    const info = computeParameterInfo(fn);
    paramInfoCache.set(fn, info);
    return info;
}

function readDescriptorValue(obj: object, desc: PropertyDescriptor): unknown {
    if ('value' in desc) return desc.value;
    if (typeof desc.get === 'function') {
        try {
            return desc.get.call(obj);
        } catch {
            return undefined;
        }
    }
    return undefined;
}

function collectSensitiveValues(
    root: unknown,
    skipSet: Set<string>,
    collected = new Set<string>(),
    seen = new Set<object>(),
    depth = 0,
    budget: TraversalBudget = { remaining: MAX_TRAVERSAL_NODES }
): Set<string> {
    if (!root || typeof root !== 'object' || seen.has(root)) return collected;
    if (depth > MAX_TRAVERSAL_DEPTH || budget.remaining <= 0) return collected;
    seen.add(root);
    budget.remaining--;

    if (Array.isArray(root) || root instanceof Set) {
        let count = 0;
        for (const item of root) {
            if (count++ >= MAX_ARRAY_ITEMS || budget.remaining <= 0) break;
            collectSensitiveValues(item, skipSet, collected, seen, depth + 1, budget);
        }
        return collected;
    }
    if (root instanceof Map) {
        let count = 0;
        for (const [k, v] of root.entries()) {
            if (count++ >= MAX_OBJECT_KEYS || budget.remaining <= 0) break;
            if (typeof k === 'string' && skipSet.has(k.toLowerCase())) {
                if (typeof v === 'string' && v.length > 0) collected.add(v);
            } else {
                collectSensitiveValues(v, skipSet, collected, seen, depth + 1, budget);
            }
        }
        return collected;
    }
    if (typeof URL !== 'undefined' && root instanceof URL) {
        if (root.password && skipSet.has('password')) collected.add(root.password);
        return collected;
    }

    let curr: object | null = root;
    while (curr && curr !== Object.prototype && curr !== Array.prototype) {
        let keyCount = 0;
        for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(curr))) {
            if (key === 'constructor' || key === '__proto__' || /^\d+$/.test(key) || key === 'length') continue;
            if (keyCount++ >= MAX_OBJECT_KEYS || budget.remaining <= 0) break;
            if (!('value' in desc) && !(typeof desc.get === 'function' && (curr === root || skipSet.has(key.toLowerCase())))) {
                continue;
            }
            const val = readDescriptorValue(root, desc);
            if (skipSet.has(key.toLowerCase())) {
                if (typeof val === 'string' && val.length > 0) collected.add(val);
            } else if (val && typeof val === 'object') {
                collectSensitiveValues(val, skipSet, collected, seen, depth + 1, budget);
            }
        }
        curr = Object.getPrototypeOf(curr) as object | null;
    }
    return collected;
}

function redactSensitiveValues(
    val: unknown,
    sensitiveValues: Set<string>,
    seen = new Map<object, unknown>(),
    depth = 0,
    budget: TraversalBudget = { remaining: MAX_TRAVERSAL_NODES }
): unknown {
    if (typeof val === 'string') {
        let str = val;
        for (const secret of sensitiveValues) {
            if (!secret) continue;
            if (str === secret) return '[REDACTED]';
            if (secret.length >= 3 && str.includes(secret)) str = str.split(secret).join('[REDACTED]');
        }
        return str;
    }
    if (!val || typeof val !== 'object') return val;
    if (seen.has(val)) return seen.get(val);
    if (depth > MAX_TRAVERSAL_DEPTH || budget.remaining <= 0) return '[Truncated]';
    budget.remaining--;

    if (Array.isArray(val)) {
        const arr: unknown[] = [];
        seen.set(val, arr);
        const limit = Math.min(val.length, MAX_ARRAY_ITEMS);
        for (let i = 0; i < limit && budget.remaining > 0; i++) {
            arr.push(redactSensitiveValues(val[i], sensitiveValues, seen, depth + 1, budget));
        }
        if (val.length > limit || budget.remaining <= 0) arr.push('[Truncated]');
        return arr;
    }

    const obj: Record<string, unknown> = {};
    seen.set(val, obj);
    let keyCount = 0;
    for (const key of Object.keys(val)) {
        if (keyCount++ >= MAX_OBJECT_KEYS || budget.remaining <= 0) break;
        obj[key] = redactSensitiveValues((val as Record<string, unknown>)[key], sensitiveValues, seen, depth + 1, budget);
    }
    return obj;
}

function defineRedactedProp(target: object, key: string, enumerable = true): void {
    Object.defineProperty(target, key, {
        value: '[REDACTED]',
        writable: true,
        enumerable,
        configurable: true,
    });
}

function hasOwnSensitiveKeys(
    obj: object,
    skipSet: Set<string>,
    seen = new Set<object>(),
    ignoreNumericKeys = false,
): boolean {
    if (!obj || typeof obj !== 'object' || seen.has(obj)) return false;
    seen.add(obj);

    if (typeof URL !== 'undefined' && obj instanceof URL) {
        return Boolean(obj.password && skipSet.has('password'));
    }

    let curr: object | null = obj;
    while (curr && curr !== Object.prototype && curr !== Array.prototype) {
        for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(curr))) {
            if (ignoreNumericKeys && (/^\d+$/.test(key) || key === 'length')) continue;
            if (key === 'constructor' || key === '__proto__') continue;
            if (skipSet.has(key.toLowerCase())) return true;
            if ('value' in desc && desc.value && typeof desc.value === 'object') {
                if (hasOwnSensitiveKeys(desc.value as object, skipSet, seen)) return true;
            }
        }
        if (obj instanceof Date || obj instanceof RegExp || (typeof Buffer !== 'undefined' && Buffer.isBuffer(obj))) {
            break;
        }
        curr = Object.getPrototypeOf(curr) as object | null;
    }
    return false;
}

function defineSanitizedGetter(
    target: object,
    key: string,
    desc: PropertyDescriptor,
    skipSet: Set<string>,
    defaultEnumerable: boolean,
): void {
    const { get: getter, set: setter } = desc as {
        get?: (this: unknown) => unknown;
        set?: (this: unknown, value: unknown) => void;
    };
    if (typeof getter !== 'function') return;
    Object.defineProperty(target, key, {
        get(this: unknown): unknown {
            const res: unknown = Reflect.apply(getter, this, []);
            return res === this ? this : sanitizeForToJSON(res, new WeakMap([[target, target]]), skipSet);
        },
        ...(typeof setter === 'function'
            ? { set(this: unknown, value: unknown): void { Reflect.apply(setter, this, [value]); } }
            : {}),
        enumerable: desc.enumerable ?? defaultEnumerable,
        configurable: true,
    });
}

function sanitizeForToJSON(
    val: unknown,
    clones: WeakMap<object, unknown>,
    skipSet: Set<string>,
    depth = 0,
    budget: TraversalBudget = { remaining: MAX_TRAVERSAL_NODES },
): unknown {
    if (!val || typeof val !== 'object') return val;
    if (clones.has(val)) return clones.get(val);
    if (depth > MAX_TRAVERSAL_DEPTH || budget.remaining <= 0) return '[REDACTED]';
    budget.remaining--;

    if (val instanceof Date) return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new Date(val.getTime());
    if (val instanceof RegExp) return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new RegExp(val.source, val.flags);
    if (typeof URL !== 'undefined' && val instanceof URL) return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new URL(val.href);
    if ((typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) || ArrayBuffer.isView(val)) {
        return hasOwnSensitiveKeys(val, skipSet, new Set(), true) ? '[REDACTED]' : val;
    }

    const proto = Object.getPrototypeOf(val) as object | null;
    const isArr = Array.isArray(val);
    const cloned = val instanceof Map
        ? new Map<unknown, unknown>()
        : val instanceof Set
          ? new Set<unknown>()
          : (isArr ? [] : Object.create(proto)) as object;
    clones.set(val, cloned);

    if (val instanceof Map) {
        const targetMap = cloned as Map<unknown, unknown>;
        let count = 0;
        for (const [k, v] of val.entries()) {
            if (count++ >= MAX_OBJECT_KEYS || budget.remaining <= 0) break;
            targetMap.set(
                sanitizeForToJSON(k, clones, skipSet, depth + 1, budget),
                sanitizeForToJSON(v, clones, skipSet, depth + 1, budget),
            );
        }
    } else if (val instanceof Set) {
        const targetSet = cloned as Set<unknown>;
        let count = 0;
        for (const item of val.values()) {
            if (count++ >= MAX_ARRAY_ITEMS || budget.remaining <= 0) break;
            targetSet.add(sanitizeForToJSON(item, clones, skipSet, depth + 1, budget));
        }
    } else if (isArr) {
        const arr = val as unknown[];
        const targetArr = cloned as unknown[];
        const limit = Math.min(arr.length, MAX_ARRAY_ITEMS);
        targetArr.length = limit;
        for (let i = 0; i < limit && budget.remaining > 0; i++) {
            if (i in arr) targetArr[i] = sanitizeForToJSON(arr[i], clones, skipSet, depth + 1, budget);
        }
    }

    let keyCount = 0;
    for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(val))) {
        if (isArr && (/^\d+$/.test(key) || key === 'length')) continue;
        if (keyCount++ >= MAX_OBJECT_KEYS) break;
        if (skipSet.has(key.toLowerCase())) {
            defineRedactedProp(cloned, key, desc.enumerable ?? true);
        } else if ('value' in desc) {
            Object.defineProperty(cloned, key, {
                value: sanitizeForToJSON(desc.value, clones, skipSet, depth + 1, budget),
                writable: desc.writable ?? true,
                enumerable: desc.enumerable ?? true,
                configurable: true,
            });
        } else if (desc.get) {
            defineSanitizedGetter(cloned, key, desc, skipSet, true);
        }
    }

    let curr = proto;
    while (curr && curr !== Object.prototype && curr !== Array.prototype) {
        for (const [prop, desc] of Object.entries(Object.getOwnPropertyDescriptors(curr))) {
            if (prop === 'constructor' || Object.prototype.hasOwnProperty.call(cloned, prop)) continue;
            if (skipSet.has(prop.toLowerCase())) defineRedactedProp(cloned, prop, true);
            else if (desc.get && prop !== 'toJSON') defineSanitizedGetter(cloned, prop, desc, skipSet, false);
        }
        curr = Object.getPrototypeOf(curr) as object | null;
    }

    return cloned;
}

function transform(
    val: unknown,
    ancestors: Set<object>,
    skipSet: Set<string> | null,
    hasSkip: boolean,
    depth = 0,
    budget: TraversalBudget = { remaining: MAX_TRAVERSAL_NODES }
): unknown {
    if (val === null || val === undefined) return val;
    if (typeof val === 'bigint') return `${val.toString()}n`;
    if (typeof val !== 'object') return val;
    if (ancestors.has(val)) return '[Circular]';
    if (val instanceof Date) return isNaN(val.getTime()) ? null : val.toISOString();
    if (depth > MAX_TRAVERSAL_DEPTH || budget.remaining <= 0) return '[Truncated]';

    budget.remaining--;
    ancestors.add(val);
    try {
        if (hasToJsonMethod(val)) {
            if (!skipSet) {
                const res = val.toJSON();
                return res === val ? '[Circular]' : transform(res, ancestors, skipSet, hasSkip, depth + 1, budget);
            }
            const sanitized = sanitizeForToJSON(val, new WeakMap(), skipSet);
            if (!sanitized || typeof sanitized !== 'object') {
                return transform(sanitized, ancestors, skipSet, hasSkip, depth + 1, budget);
            }
            if (!hasToJsonMethod(sanitized)) {
                if (hasSkip) throw new Error('Sanitization failed');
                return '[REDACTED]';
            }
            let res: unknown;
            try {
                res = sanitized.toJSON();
            } catch (err) {
                if (hasSkip) throw err;
                return '[REDACTED]';
            }
            if (res === sanitized || res === val) return '[Circular]';
            ancestors.add(sanitized);
            try {
                return transform(res, ancestors, skipSet, hasSkip, depth + 1, budget);
            } finally {
                ancestors.delete(sanitized);
            }
        }

        if (Array.isArray(val)) {
            const arr: unknown[] = [];
            const limit = Math.min(val.length, MAX_ARRAY_ITEMS);
            for (let i = 0; i < limit; i++) {
                if (budget.remaining <= 0) {
                    arr.push('[Truncated]');
                    return arr;
                }
                try {
                    arr.push(transform(val[i], ancestors, skipSet, hasSkip, depth + 1, budget));
                } catch (err) {
                    if (hasSkip) throw err;
                    arr.push('[Unserializable]');
                }
            }
            if (val.length > limit) arr.push('[Truncated]');
            return arr;
        }

        const obj: Record<string, unknown> = {};
        const keys = Object.keys(val);
        const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
        for (let i = 0; i < limit; i++) {
            const key = keys[i];
            if (skipSet && skipSet.has(key.toLowerCase())) {
                obj[key] = '[REDACTED]';
            } else if (budget.remaining <= 0) {
                obj[key] = '[Truncated]';
                break;
            } else {
                try {
                    obj[key] = transform((val as Record<string, unknown>)[key], ancestors, skipSet, hasSkip, depth + 1, budget);
                } catch (err) {
                    if (hasSkip) throw err;
                    obj[key] = '[Unserializable]';
                }
            }
        }
        return obj;
    } finally {
        ancestors.delete(val);
    }
}

function serializeValue(
    value: unknown,
    skipSet: Set<string> | null,
    hasSkip: boolean,
    maxLength: number,
    fallback: string,
    seedSensitive?: Set<string>
): string {
    try {
        const sensitiveValues = skipSet
            ? collectSensitiveValues(value, skipSet, seedSensitive)
            : new Set<string>();
        const transformed = transform(value, new Set(), skipSet, hasSkip);
        const redacted = sensitiveValues.size > 0
            ? redactSensitiveValues(transformed, sensitiveValues)
            : transformed;
        const str = JSON.stringify(redacted);
        return (str ?? (hasSkip ? '[REDACTED]' : fallback)).slice(0, maxLength);
    } catch {
        return hasSkip ? '[REDACTED]' : fallback;
    }
}

export function safeStringify(
    value: unknown,
    skipArgs?: readonly (string | number)[],
    maxLength = 1000
): string {
    const entries = skipArgs ? skipArgs.map((s) => String(s).toLowerCase().trim()).filter(Boolean) : [];
    const skipSet = entries.length > 0 ? new Set(entries) : null;
    return serializeValue(value, skipSet, entries.length > 0, maxLength, '[Unserializable]');
}

export function safeSerializeArgs(
    arg1: unknown,
    arg2?: unknown,
    arg3?: unknown,
    arg4 = 1000
): string | undefined {
    let fn: unknown;
    let args: unknown[];
    let skipArgs: readonly (string | number)[] | undefined;
    let maxLength: number;

    if (Array.isArray(arg1)) {
        args = arg1;
        skipArgs = arg2 as readonly (string | number)[] | undefined;
        maxLength = typeof arg3 === 'number' ? arg3 : 1000;
    } else if (Array.isArray(arg2)) {
        fn = arg1;
        args = arg2;
        skipArgs = arg3 as readonly (string | number)[] | undefined;
        maxLength = arg4;
    } else {
        return '[]';
    }

    const entries = skipArgs ? skipArgs.map((s) => String(s).toLowerCase().trim()).filter(Boolean) : [];
    const hasSkip = entries.length > 0;
    const skipSet = hasSkip ? new Set(entries) : null;
    const hasNamedSkip = entries.some((entry) => !POSITIONAL_RE.test(entry));

    let paramInfo: ResolvedParamInfo | null = null;
    if (hasNamedSkip) {
        paramInfo = resolveParameterInfo(fn);
        if (!paramInfo) return undefined;
    }

    if (args.length === 0) return '[]';

    try {
        const seedSensitive = new Set<string>();
        const processedArgs = args.map((arg, idx) => {
            const paramName = paramInfo
                ? idx < paramInfo.names.length
                    ? paramInfo.names[idx]
                    : idx >= paramInfo.restStartIndex
                      ? paramInfo.restName
                      : null
                : null;
            const matchesPositional = Boolean(skipSet && (skipSet.has(String(idx)) || skipSet.has(`arg${idx}`)));
            const matchesParamName = Boolean(skipSet && paramName && skipSet.has(paramName.toLowerCase()));
            if (matchesPositional || matchesParamName) {
                if (typeof arg === 'string' && arg.length > 0) seedSensitive.add(arg);
                return '[REDACTED]';
            }
            return arg;
        });

        return serializeValue(processedArgs, skipSet, hasSkip, maxLength, '[]', seedSensitive);
    } catch {
        return hasSkip ? '[REDACTED]' : '[]';
    }
}

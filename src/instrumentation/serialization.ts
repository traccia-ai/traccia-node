/**
 * Generic argument serialization and redaction utilities for instrumentation.
 * Supports positional, named-parameter, and property-key redaction, handles cycles and BigInts,
 * redacts on separate cloned representations without mutating original arguments,
 * and fails closed (or omits argument capture when named parameters cannot be resolved).
 */

interface JsonSerializable {
    toJSON(): unknown;
}

interface TypedAccessorDescriptor {
    get?: (this: unknown) => unknown;
    set?: (this: unknown, value: unknown) => void;
    enumerable?: boolean;
}

interface ResolvedParamInfo {
    names: (string | null)[];
    restName: string | null;
    restStartIndex: number;
}

function hasToJsonMethod(obj: unknown): obj is JsonSerializable {
    return Boolean(obj && typeof obj === 'object' && typeof (obj as Partial<JsonSerializable>).toJSON === 'function');
}

function isPositionalSkipEntry(entry: string): boolean {
    return /^(?:arg)?\d+$/.test(entry);
}

function isIdentStart(ch: string): boolean {
    return /^[\p{ID_Start}$_]$/u.test(ch);
}

function isIdentPart(ch: string): boolean {
    return /^[\p{ID_Continue}$\u200c\u200d]$/u.test(ch);
}

function skipStringOrTemplate(src: string, idx: number): number {
    const quote = src[idx];
    if (quote === "'" || quote === '"') {
        idx++;
        while (idx < src.length) {
            if (src[idx] === '\\') {
                idx += 2;
            } else if (src[idx] === quote) {
                return idx + 1;
            } else {
                idx++;
            }
        }
        return src.length;
    }

    if (quote === '`') {
        idx++;
        while (idx < src.length) {
            if (src[idx] === '\\') {
                idx += 2;
            } else if (src[idx] === '`') {
                return idx + 1;
            } else if (src[idx] === '$' && src[idx + 1] === '{') {
                idx += 2;
                let depth = 1;
                while (idx < src.length && depth > 0) {
                    const ch = src[idx];
                    if (ch === "'" || ch === '"' || ch === '`') {
                        idx = skipStringOrTemplate(src, idx);
                    } else if (ch === '/' && src[idx + 1] === '/') {
                        while (idx < src.length && src[idx] !== '\n' && src[idx] !== '\r') idx++;
                    } else if (ch === '/' && src[idx + 1] === '*') {
                        const close = src.indexOf('*/', idx + 2);
                        idx = close === -1 ? src.length : close + 2;
                    } else if (ch === '{') {
                        depth++;
                        idx++;
                    } else if (ch === '}') {
                        depth--;
                        idx++;
                    } else {
                        idx++;
                    }
                }
            } else {
                idx++;
            }
        }
        return src.length;
    }

    return idx + 1;
}

function skipWhitespaceAndComments(src: string, idx: number): number {
    while (idx < src.length) {
        if (/\s/.test(src[idx])) {
            idx++;
        } else if (src[idx] === '/' && src[idx + 1] === '/') {
            idx += 2;
            while (idx < src.length && src[idx] !== '\n' && src[idx] !== '\r') {
                idx++;
            }
        } else if (src[idx] === '/' && src[idx + 1] === '*') {
            const close = src.indexOf('*/', idx + 2);
            if (close === -1) return src.length;
            idx = close + 2;
        } else {
            break;
        }
    }
    return idx;
}

function skipBalanced(src: string, idx: number, openChar: string, closeChar: string): number {
    if (src[idx] !== openChar) return -1;
    let depth = 0;
    while (idx < src.length) {
        const ch = src[idx];
        if (ch === "'" || ch === '"' || ch === '`') {
            idx = skipStringOrTemplate(src, idx);
            continue;
        }
        if (ch === '/' && (src[idx + 1] === '/' || src[idx + 1] === '*')) {
            idx = skipWhitespaceAndComments(src, idx);
            continue;
        }
        if (ch === openChar) {
            depth++;
        } else if (ch === closeChar) {
            depth--;
            if (depth === 0) return idx + 1;
        }
        idx++;
    }
    return -1;
}

function readIdentifier(src: string, idx: number): { name: string; next: number } | null {
    if (idx >= src.length || !isIdentStart(src[idx])) return null;
    let end = idx + 1;
    while (end < src.length && isIdentPart(src[end])) {
        end++;
    }
    return { name: src.slice(idx, end), next: end };
}

function stripCommentsPreservingStrings(src: string): string {
    let out = '';
    let idx = 0;
    while (idx < src.length) {
        const ch = src[idx];
        if (ch === "'" || ch === '"' || ch === '`') {
            const next = skipStringOrTemplate(src, idx);
            out += src.slice(idx, next);
            idx = next;
        } else if (ch === '/' && src[idx + 1] === '/') {
            idx += 2;
            while (idx < src.length && src[idx] !== '\n' && src[idx] !== '\r') idx++;
            out += ' ';
        } else if (ch === '/' && src[idx + 1] === '*') {
            const close = src.indexOf('*/', idx + 2);
            idx = close === -1 ? src.length : close + 2;
            out += ' ';
        } else {
            out += ch;
            idx++;
        }
    }
    return out;
}

function splitTopLevelCommas(src: string): string[] {
    const parts: string[] = [];
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let start = 0;
    let idx = 0;

    while (idx < src.length) {
        const ch = src[idx];
        if (ch === "'" || ch === '"' || ch === '`') {
            idx = skipStringOrTemplate(src, idx);
            continue;
        }
        if (ch === '/' && (src[idx + 1] === '/' || src[idx + 1] === '*')) {
            idx = skipWhitespaceAndComments(src, idx);
            continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth--;
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
            parts.push(src.slice(start, idx));
            start = idx + 1;
        }
        idx++;
    }

    parts.push(src.slice(start));
    return parts;
}

function findTopLevelEquals(src: string): number {
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let idx = 0;

    while (idx < src.length) {
        const ch = src[idx];
        if (ch === "'" || ch === '"' || ch === '`') {
            idx = skipStringOrTemplate(src, idx);
            continue;
        }
        if (ch === '/' && (src[idx + 1] === '/' || src[idx + 1] === '*')) {
            idx = skipWhitespaceAndComments(src, idx);
            continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth--;
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        else if (
            ch === '=' &&
            parenDepth === 0 &&
            bracketDepth === 0 &&
            braceDepth === 0 &&
            src[idx + 1] !== '>'
        ) {
            return idx;
        }
        idx++;
    }
    return -1;
}

function isSimpleShorthandObjectDestructuring(pattern: string): boolean {
    const inner = pattern.slice(1, -1).trim();
    if (!inner) return true;
    const entries = splitTopLevelCommas(inner);
    for (let i = 0; i < entries.length; i++) {
        const cleaned = stripCommentsPreservingStrings(entries[i]).trim();
        if (!cleaned) {
            if (i === entries.length - 1) break;
            return false;
        }
        if (cleaned.startsWith('...')) {
            return false;
        }
        const eqIdx = findTopLevelEquals(cleaned);
        const lhs = (eqIdx === -1 ? cleaned : cleaned.slice(0, eqIdx)).trim();
        if (!/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(lhs)) {
            return false;
        }
    }
    return true;
}

function parseHeaderAndParams(src: string): { singleParam?: string; paramsRaw?: string } | null {
    let pos = skipWhitespaceAndComments(src, 0);
    const firstIdent = readIdentifier(src, pos);
    if (firstIdent?.name === 'class') {
        return null;
    }

    if (firstIdent?.name === 'async') {
        const afterAsync = skipWhitespaceAndComments(src, firstIdent.next);
        if (src.slice(afterAsync, afterAsync + 2) === '=>') {
            return { singleParam: 'async' };
        }
        pos = afterAsync;
    }

    if (src[pos] !== '(') {
        const kwIdent = readIdentifier(src, pos);
        if (kwIdent?.name === 'function') {
            pos = skipWhitespaceAndComments(src, kwIdent.next);
            if (src[pos] === '*') {
                pos = skipWhitespaceAndComments(src, pos + 1);
            }
            const fnName = readIdentifier(src, pos);
            if (fnName) {
                pos = skipWhitespaceAndComments(src, fnName.next);
            }
        } else {
            if (src[pos] === '*') {
                pos = skipWhitespaceAndComments(src, pos + 1);
            }
            if (src[pos] === '[') {
                const afterBracket = skipBalanced(src, pos, '[', ']');
                if (afterBracket === -1) return null;
                pos = skipWhitespaceAndComments(src, afterBracket);
            } else if (src[pos] === "'" || src[pos] === '"') {
                pos = skipWhitespaceAndComments(src, skipStringOrTemplate(src, pos));
            } else if (pos < src.length && /^\d/.test(src[pos])) {
                while (pos < src.length && /[\w.]/.test(src[pos])) pos++;
                pos = skipWhitespaceAndComments(src, pos);
            } else {
                if (src[pos] === '#') pos++;
                const ident = readIdentifier(src, pos);
                if (!ident) return null;
                const afterIdent = skipWhitespaceAndComments(src, ident.next);
                if (src.slice(afterIdent, afterIdent + 2) === '=>') {
                    return { singleParam: ident.name };
                }
                if ((ident.name === 'get' || ident.name === 'set') && src[afterIdent] !== '(') {
                    if (src[afterIdent] === '[') {
                        const afterBracket = skipBalanced(src, afterIdent, '[', ']');
                        if (afterBracket === -1) return null;
                        pos = skipWhitespaceAndComments(src, afterBracket);
                    } else if (src[afterIdent] === "'" || src[afterIdent] === '"') {
                        pos = skipWhitespaceAndComments(src, skipStringOrTemplate(src, afterIdent));
                    } else {
                        const propIdent = readIdentifier(src, afterIdent);
                        if (!propIdent) return null;
                        pos = skipWhitespaceAndComments(src, propIdent.next);
                    }
                } else {
                    pos = afterIdent;
                }
            }
        }
    }

    if (src[pos] !== '(') return null;
    const afterParen = skipBalanced(src, pos, '(', ')');
    if (afterParen === -1) return null;

    const bodyStart = skipWhitespaceAndComments(src, afterParen);
    if (src.slice(bodyStart, bodyStart + 2) !== '=>' && src[bodyStart] !== '{') {
        return null;
    }
    if (src[bodyStart] === '{' && /^\{\s*\[native code\]\s*\}/.test(src.slice(bodyStart))) {
        return null;
    }

    return { paramsRaw: src.slice(pos + 1, afterParen - 1) };
}

function resolveParameterInfo(fn: unknown): ResolvedParamInfo | null {
    if (typeof fn !== 'function') return null;

    let src: string;
    try {
        src = Function.prototype.toString.call(fn);
    } catch {
        return null;
    }

    const parsed = parseHeaderAndParams(src);
    if (!parsed) return null;

    if (parsed.singleParam !== undefined) {
        return {
            names: [parsed.singleParam],
            restName: null,
            restStartIndex: Infinity,
        };
    }

    const paramsRaw = parsed.paramsRaw ?? '';
    if (paramsRaw.trim() === '') {
        return { names: [], restName: null, restStartIndex: Infinity };
    }

    const chunks = splitTopLevelCommas(paramsRaw);
    const names: (string | null)[] = [];
    let restName: string | null = null;
    let restStartIndex = Infinity;

    for (let i = 0; i < chunks.length; i++) {
        const cleaned = stripCommentsPreservingStrings(chunks[i]).trim();
        if (!cleaned) {
            if (i === chunks.length - 1) break;
            return null;
        }

        const eqIdx = findTopLevelEquals(cleaned);
        let pattern = (eqIdx === -1 ? cleaned : cleaned.slice(0, eqIdx)).trim();
        let isRest = false;
        if (pattern.startsWith('...')) {
            isRest = true;
            pattern = pattern.slice(3).trim();
        }

        if (/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(pattern)) {
            if (isRest) {
                restName = pattern;
                restStartIndex = names.length;
                break;
            }
            names.push(pattern);
        } else if (!isRest && pattern.startsWith('{') && pattern.endsWith('}')) {
            if (!isSimpleShorthandObjectDestructuring(pattern)) {
                return null;
            }
            names.push(null);
        } else {
            return null;
        }
    }

    return { names, restName, restStartIndex };
}

function collectSensitiveValues(
    root: unknown,
    skipSet: Set<string>,
    collected = new Set<string>(),
    seen = new Set<object>()
): Set<string> {
    function walk(obj: unknown) {
        if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
        seen.add(obj);

        if (Array.isArray(obj)) {
            for (const item of obj) walk(item);
            return;
        }

        if (obj instanceof Map) {
            for (const [k, v] of obj.entries()) {
                if (typeof k === 'string' && skipSet.has(k.toLowerCase())) {
                    if (typeof v === 'string' && v.length > 0) collected.add(v);
                } else {
                    walk(v);
                }
            }
            return;
        }

        if (obj instanceof Set) {
            for (const val of obj.values()) {
                walk(val);
            }
            return;
        }

        if (typeof URL !== 'undefined' && obj instanceof URL) {
            if (obj.password && skipSet.has('password')) {
                collected.add(obj.password);
            }
            return;
        }

        let curr: object | null = obj;
        while (curr && curr !== Object.prototype && curr !== Array.prototype) {
            const descs = Object.getOwnPropertyDescriptors(curr);
            for (const [key, desc] of Object.entries(descs)) {
                if (key === 'constructor' || key === '__proto__' || /^\d+$/.test(key) || key === 'length') continue;
                const isSensitive = skipSet.has(key.toLowerCase());
                if (isSensitive) {
                    if ('value' in desc) {
                        if (typeof desc.value === 'string' && desc.value.length > 0) {
                            collected.add(desc.value);
                        }
                    } else if (desc.get && typeof desc.get === 'function') {
                        try {
                            const val = desc.get.call(obj);
                            if (typeof val === 'string' && val.length > 0) {
                                collected.add(val);
                            }
                        } catch {
                            // ignore getter errors
                        }
                    }
                } else {
                    if ('value' in desc && desc.value && typeof desc.value === 'object') {
                        walk(desc.value);
                    } else if (desc.get && typeof desc.get === 'function' && curr === obj) {
                        try {
                            const val = desc.get.call(obj);
                            if (val && typeof val === 'object') {
                                walk(val);
                            }
                        } catch {
                            // ignore getter errors
                        }
                    }
                }
            }
            curr = Object.getPrototypeOf(curr);
        }
    }

    walk(root);
    return collected;
}

function redactSensitiveValues(
    val: unknown,
    sensitiveValues: Set<string>,
    seen = new Map<object, unknown>()
): unknown {
    if (val === null || val === undefined) return val;

    if (typeof val === 'string') {
        let str = val;
        for (const secret of sensitiveValues) {
            if (!secret) continue;
            if (str === secret) {
                return '[REDACTED]';
            }
            if (secret.length >= 3 && str.includes(secret)) {
                str = str.split(secret).join('[REDACTED]');
            }
        }
        return str;
    }

    if (typeof val !== 'object') {
        return val;
    }

    if (seen.has(val)) {
        return seen.get(val);
    }

    if (Array.isArray(val)) {
        const arr: unknown[] = [];
        seen.set(val, arr);
        for (let i = 0; i < val.length; i++) {
            arr.push(redactSensitiveValues(val[i], sensitiveValues, seen));
        }
        return arr;
    }

    const source = val as Record<string, unknown>;
    const obj: Record<string, unknown> = {};
    seen.set(val, obj);
    for (const key of Object.keys(source)) {
        obj[key] = redactSensitiveValues(source[key], sensitiveValues, seen);
    }
    return obj;
}

function defineSanitizedGetter(
    target: object,
    key: string,
    desc: PropertyDescriptor,
    skipSet: Set<string>,
    defaultEnumerable: boolean,
): void {
    const typed = desc as TypedAccessorDescriptor;
    const getter = typed.get;
    const setter = typed.set;
    if (typeof getter !== 'function') return;
    Object.defineProperty(target, key, {
        get(this: unknown): unknown {
            const res = Reflect.apply(getter, this, []);
            if (res === this) return this;
            return sanitizeForToJSON(res, new WeakMap([[target, target]]), skipSet);
        },
        ...(typeof setter === 'function'
            ? {
                  set(this: unknown, value: unknown): void {
                      Reflect.apply(setter, this, [value]);
                  },
              }
            : {}),
        enumerable: typed.enumerable ?? defaultEnumerable,
        configurable: true,
    });
}

function hasOwnSensitiveKeys(
    obj: object,
    skipSet: Set<string>,
    seen: Set<object> = new Set(),
    ignoreNumericKeys = false,
): boolean {
    if (!obj || typeof obj !== 'object' || seen.has(obj)) return false;
    seen.add(obj);

    if (typeof URL !== 'undefined' && obj instanceof URL) {
        return Boolean(obj.password && skipSet.has('password'));
    }

    if (obj instanceof Date || obj instanceof RegExp || (typeof Buffer !== 'undefined' && Buffer.isBuffer(obj))) {
        const descs = Object.getOwnPropertyDescriptors(obj);
        for (const [key] of Object.entries(descs)) {
            if (skipSet.has(key.toLowerCase())) return true;
        }
        return false;
    }

    let curr: object | null = obj;
    while (curr && curr !== Object.prototype && curr !== Array.prototype) {
        const descs = Object.getOwnPropertyDescriptors(curr);
        for (const [key, desc] of Object.entries(descs)) {
            if (ignoreNumericKeys && (/^\d+$/.test(key) || key === 'length')) {
                continue;
            }
            if (key === 'constructor' || key === '__proto__') {
                continue;
            }
            if (skipSet.has(key.toLowerCase())) {
                return true;
            }
            if ('value' in desc && desc.value && typeof desc.value === 'object') {
                if (hasOwnSensitiveKeys(desc.value as object, skipSet, seen)) {
                    return true;
                }
            }
        }
        curr = Object.getPrototypeOf(curr);
    }
    return false;
}

function redactExtraDescriptors(
    source: object,
    target: object,
    clones: WeakMap<object, unknown>,
    skipSet: Set<string>,
    skipNumericAndLength: boolean,
): void {
    const descriptors = Object.getOwnPropertyDescriptors(source);
    for (const [key, desc] of Object.entries(descriptors)) {
        if (skipNumericAndLength && (/^\d+$/.test(key) || key === 'length')) {
            continue;
        }
        if (skipSet.has(key.toLowerCase())) {
            Object.defineProperty(target, key, {
                value: '[REDACTED]',
                writable: true,
                enumerable: desc.enumerable ?? true,
                configurable: true,
            });
        } else if ('value' in desc) {
            Object.defineProperty(target, key, {
                value: sanitizeForToJSON(desc.value, clones, skipSet),
                writable: desc.writable ?? true,
                enumerable: desc.enumerable ?? true,
                configurable: true,
            });
        } else if (desc.get) {
            defineSanitizedGetter(target, key, desc, skipSet, true);
        }
    }
}

function sanitizeForToJSON(
    val: unknown,
    clones: WeakMap<object, unknown>,
    skipSet: Set<string>,
): unknown {
    if (val === null || val === undefined || typeof val !== 'object') {
        return val;
    }

    if (clones.has(val)) {
        return clones.get(val);
    }

    if (val instanceof Date) {
        return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new Date(val.getTime());
    }

    if (val instanceof RegExp) {
        return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new RegExp(val.source, val.flags);
    }

    if (typeof URL !== 'undefined' && val instanceof URL) {
        return hasOwnSensitiveKeys(val, skipSet) ? '[REDACTED]' : new URL(val.href);
    }

    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) {
        return hasOwnSensitiveKeys(val, skipSet, new Set(), true) ? '[REDACTED]' : val;
    }

    if (ArrayBuffer.isView(val)) {
        return hasOwnSensitiveKeys(val, skipSet, new Set(), true) ? '[REDACTED]' : val;
    }

    if (val instanceof Map) {
        const cloned = new Map<unknown, unknown>();
        clones.set(val, cloned);
        for (const [k, v] of val.entries()) {
            cloned.set(sanitizeForToJSON(k, clones, skipSet), sanitizeForToJSON(v, clones, skipSet));
        }
        redactExtraDescriptors(val, cloned, clones, skipSet, false);
        return cloned;
    }

    if (val instanceof Set) {
        const cloned = new Set<unknown>();
        clones.set(val, cloned);
        for (const item of val.values()) {
            cloned.add(sanitizeForToJSON(item, clones, skipSet));
        }
        redactExtraDescriptors(val, cloned, clones, skipSet, false);
        return cloned;
    }

    const proto: unknown = Object.getPrototypeOf(val);
    const isArr = Array.isArray(val);
    const sanitized = (isArr ? [] : Object.create(proto as object | null)) as object;
    clones.set(val, sanitized);

    if (isArr) {
        const arr = val as unknown[];
        const targetArr = sanitized as unknown[];
        targetArr.length = arr.length;
        for (let i = 0; i < arr.length; i++) {
            if (i in arr) {
                targetArr[i] = sanitizeForToJSON(arr[i], clones, skipSet);
            }
        }
    }

    redactExtraDescriptors(val, sanitized, clones, skipSet, isArr);

    let curr = proto as object | null;
    while (curr && curr !== Object.prototype && curr !== Array.prototype) {
        const protoDescs = Object.getOwnPropertyDescriptors(curr);
        for (const [prop, desc] of Object.entries(protoDescs)) {
            if (prop === 'constructor' || Object.prototype.hasOwnProperty.call(sanitized, prop)) {
                continue;
            }
            if (skipSet.has(prop.toLowerCase())) {
                Object.defineProperty(sanitized, prop, {
                    value: '[REDACTED]',
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
            } else if (desc.get && prop !== 'toJSON') {
                defineSanitizedGetter(sanitized, prop, desc, skipSet, false);
            }
        }
        curr = Object.getPrototypeOf(curr) as object | null;
    }

    return sanitized;
}

function transform(
    val: unknown,
    ancestors: Set<object>,
    skipSet: Set<string> | null,
    hasSkip: boolean
): unknown {
    if (val === null || val === undefined) return val;
    if (typeof val === 'bigint') return `${val.toString()}n`;
    if (typeof val !== 'object') return val;

    if (ancestors.has(val)) {
        return '[Circular]';
    }

    if (val instanceof Date) {
        return isNaN(val.getTime()) ? null : val.toISOString();
    }

    ancestors.add(val);
    try {
        if (hasToJsonMethod(val)) {
            if (skipSet) {
                // Redact a separate cloned representation so original arguments are never mutated
                const sanitized = sanitizeForToJSON(val, new WeakMap(), skipSet);
                if (!sanitized || typeof sanitized !== 'object') {
                    return transform(sanitized, ancestors, skipSet, hasSkip);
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
                if (res === sanitized || res === val) {
                    return '[Circular]';
                }
                ancestors.add(sanitized);
                try {
                    return transform(res, ancestors, skipSet, hasSkip);
                } finally {
                    ancestors.delete(sanitized);
                }
            } else {
                const res = val.toJSON();
                if (res === val) {
                    return '[Circular]';
                }
                return transform(res, ancestors, skipSet, hasSkip);
            }
        }

        if (Array.isArray(val)) {
            const arr: unknown[] = [];
            for (let i = 0; i < val.length; i++) {
                try {
                    arr.push(transform(val[i], ancestors, skipSet, hasSkip));
                } catch (err) {
                    if (hasSkip) throw err;
                    arr.push('[Unserializable]');
                }
            }
            return arr;
        }

        const obj: Record<string, unknown> = {};
        for (const key of Object.keys(val)) {
            if (skipSet && skipSet.has(key.toLowerCase())) {
                obj[key] = '[REDACTED]';
            } else {
                try {
                    obj[key] = transform((val as Record<string, unknown>)[key], ancestors, skipSet, hasSkip);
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

export function safeStringify(
    value: unknown,
    skipArgs?: readonly (string | number)[],
    maxLength = 1000
): string {
    const hasSkip = Boolean(skipArgs && skipArgs.length > 0);
    const skipSet = skipArgs && skipArgs.length > 0
        ? new Set(skipArgs.map((s) => String(s).toLowerCase().trim()))
        : null;

    try {
        const sensitiveValues = skipSet ? collectSensitiveValues(value, skipSet) : new Set<string>();
        const transformed = transform(value, new Set(), skipSet, hasSkip);
        const redacted = sensitiveValues.size > 0 ? redactSensitiveValues(transformed, sensitiveValues) : transformed;
        const str = JSON.stringify(redacted);
        return (str ?? (hasSkip ? '[REDACTED]' : '[Unserializable]')).slice(0, maxLength);
    } catch {
        return hasSkip ? '[REDACTED]' : '[Unserializable]';
    }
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

    const normalizedEntries = skipArgs
        ? skipArgs.map((s) => String(s).toLowerCase().trim()).filter(Boolean)
        : [];
    const hasSkip = normalizedEntries.length > 0;
    const skipSet = hasSkip ? new Set(normalizedEntries) : null;
    const hasNamedSkip = normalizedEntries.some((entry) => !isPositionalSkipEntry(entry));

    let paramInfo: ResolvedParamInfo | null = null;
    if (hasNamedSkip) {
        paramInfo = resolveParameterInfo(fn);
        if (!paramInfo) {
            return undefined;
        }
    }

    if (args.length === 0) {
        return '[]';
    }

    try {
        const sensitiveValues = skipSet ? collectSensitiveValues(args, skipSet) : new Set<string>();
        // Redact arguments matching positional indices (e.g. 0, '1') or resolved parameter names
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
                if (typeof arg === 'string' && arg.length > 0) {
                    sensitiveValues.add(arg);
                }
                return '[REDACTED]';
            }
            return arg;
        });

        const transformed = transform(processedArgs, new Set(), skipSet, hasSkip);
        const redacted = sensitiveValues.size > 0 ? redactSensitiveValues(transformed, sensitiveValues) : transformed;
        const str = JSON.stringify(redacted);
        return (str ?? (hasSkip ? '[REDACTED]' : '[]')).slice(0, maxLength);
    } catch {
        return hasSkip ? '[REDACTED]' : '[]';
    }
}

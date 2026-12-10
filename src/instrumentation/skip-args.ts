/** `observe({ skipArgs })`: which arguments are kept out of the `function.args` span attribute. */

import { isOwnRealmPlainObject } from '../utils/json-safe';

const IDENT = /^[A-Za-z_$][\w$]*$/;

export interface ParamName {
    name: string;
    rest: boolean;
}

/** Remove comments so they cannot confuse the parameter scanner. */
function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * Split the text between the parameter list's parentheses at top-level commas.
 * Returns null when the list cannot be found or is unbalanced.
 */
function paramListSegments(src: string): string[] | null {
    const open = src.indexOf('(');
    if (open < 0) return null;
    const segments: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let current = '';
    for (let i = open + 1; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            current += ch;
            if (ch === '\\') {
                current += src[++i] ?? '';
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            current += ch;
        } else if (ch === '(' || ch === '[' || ch === '{') {
            depth++;
            current += ch;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (depth === 0) {
                if (ch !== ')') return null;
                segments.push(current);
                return segments;
            }
            depth--;
            current += ch;
        } else if (ch === ',' && depth === 0) {
            segments.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    return null;
}

/** Best-effort parameter names of `fn` (null for destructuring; [] when unparsable). */
export function parameterNames(fn: unknown): (ParamName | null)[] {
    if (typeof fn !== 'function') return [];
    let src: string;
    try {
        src = stripComments(Function.prototype.toString.call(fn)).trim();
    } catch {
        return [];
    }

    // Single unparenthesised arrow parameter: `x => ...`, `async x => ...`.
    const bareArrow = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(src);
    if (bareArrow && bareArrow[1] !== 'async') {
        return [{ name: bareArrow[1], rest: false }];
    }

    const segments = paramListSegments(src);
    if (!segments) return [];
    const names: (ParamName | null)[] = [];
    for (const raw of segments) {
        const seg = raw.trim();
        if (seg === '') continue; // trailing comma or empty list
        const rest = seg.startsWith('...');
        // Drop the default value: everything from the first top-level '='.
        const head = (rest ? seg.slice(3) : seg).split('=')[0].trim();
        names.push(IDENT.test(head) ? { name: head, rest } : null);
    }
    return names;
}

/** The arguments to record, with `skip` applied; `args` itself when nothing is skipped, never mutated. */
export function applySkipArgs(
    args: unknown[],
    skip: readonly string[] | undefined,
    params: (ParamName | null)[]
): unknown[] {
    if (!skip || skip.length === 0) return args;
    const skipSet = new Set(skip);

    const kept: unknown[] = [];
    for (let i = 0; i < args.length; i++) {
        const param = params[Math.min(i, params.length - 1)];
        // Past the declared list only a rest parameter still owns the argument.
        const owner = i < params.length ? param : param?.rest ? param : null;
        if (owner && skipSet.has(owner.name)) continue;
        kept.push(args[i]);
    }

    // Keys of every object argument too: a framework's execute(input, options) destructures input.
    const stripped = kept.map((arg) =>
        !Array.isArray(arg) && isOwnRealmPlainObject(arg) && Object.keys(arg).some((k) => skipSet.has(k))
            ? Object.fromEntries(Object.entries(arg).filter(([k]) => !skipSet.has(k)))
            : arg,
    );
    return stripped.some((arg, i) => arg !== kept[i]) || kept.length !== args.length ? stripped : args;
}

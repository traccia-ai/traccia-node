
import { getTracer } from '../auto';
import { SpanStatus } from '../types';
import { ATTR_GUARDRAIL_TRIGGERED, ATTR_GUARDRAIL_NAME, ATTR_GUARDRAIL_CATEGORY } from '../guardrails/constants';
import { IdempotencyTools, idempotencyTools, storeIdempotencyTools } from '../config/runtime-config';
import { ToolSettingsReply } from '../governance/policy';
import { governedToolCall, IdempotencyConfig, IdempotentToolCall, noteRetrievalAttributes, rememberToolResult } from '../governance/pep';
import { spanLocalRootId } from '../governance/evidence';
import { effectiveSpec, missingUiKeyField, uiSettings } from '../governance/idempotency-ui';
import { coerceKeyTypes, KEY_TYPES, KeyType, Unkeyable, isPlainObject, isPositional, markPositional, unkeyableFrom } from '../governance/idempotency-key';
import { safeStringify } from '../utils/json-safe';
import { applySkipArgs, parameterNames } from './skip-args';

export interface ObserveOptions {
    name?: string;
    attributes?: Record<string, unknown>;
    type?: 'span' | 'tool' | 'llm' | 'guardrail';
    /** Alias of `type`. Matches Python `as_type=`. */
    asType?: 'span' | 'tool' | 'llm' | 'guardrail';
    as_type?: 'span' | 'tool' | 'llm' | 'guardrail';
    /**
     * Names of arguments to keep out of the `function.args` span attribute (tokens, PII).
     * A name matches a parameter name read from the function's source (a listed `...rest`
     * drops all it collects; destructured or minified parameters never match), or a top-level
     * key of any plain-object argument. The function still gets all its arguments.
     */
    skipArgs?: string[];
    skipResult?: boolean;
    tags?: string[];
    guardrailName?: string;
    guardrailCategory?: string;
}

/** The idempotency options `govern({ asType: 'tool', ... })` takes; `observe()` refuses them. */
export interface IdempotencyOptions {
    /**
     * Give each call a key, read inside the tool with `idempotencyKey()`. It is committed when the
     * tool resolves, and held as unconfirmed when it throws unless the failure is definite
     * (`DefiniteFailure` or `releaseOn`), which releases it.
     */
    idempotent?: boolean;
    /** Key only these properties of the first (object) argument; a trailing '?' marks one optional. */
    keyFields?: string[];
    /** Hold the key when this accepts any error in the chain (`cause`, group `errors`), even below a definite one. */
    unconfirmedOn?: (error: unknown) => boolean;
    /**
     * Release the key when this returns `true` for the thrown error. Accept only errors raised
     * before any request could have done the work.
     */
    releaseOn?: (error: unknown) => boolean;
    /** Release unconfirmed failures too, for a downstream that dedupes by the key. */
    releaseUnconfirmed?: boolean;
    /** `'workspace'` gives every agent the same key for the same call. Default `'agent'`. */
    idempotencyScope?: 'agent' | 'workspace';
    /**
     * Called with the tool's `this` and arguments; returns non-argument values that tell calls
     * apart (the account on `this`, the tenant). Undefined or null adds nothing.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    keyExtra?: (this: any, ...args: any[]) => unknown;
    /** How long (ms, default 30000) a call denied as in flight waits and re-checks; 0 throws at once. */
    inFlightWaitMs?: number;
    /** Convert these fields before keying, so 123 and '123' key the same; the tool gets the originals. */
    keyTypes?: Record<string, KeyType>;
    /**
     * The tool's parameter names, in order, for a tool that takes positional arguments:
     * `transfer('A', 10)` with `['account', 'amount']` keys as `{ account: 'A', amount: 10 }`, the
     * same key a Python tool `transfer(account, amount)` gets. Without it such a call keys as
     * `{ args: [...] }`. Names are not read from the function: bundlers rename parameters. Also for
     * a tool picked in the dashboard, so it needs no `idempotent: true`.
     */
    argNames?: string[];
}

// The Record type fails to compile when a name is missing or extra.
const IDEMPOTENCY_OPTION_NAMES: Record<keyof IdempotencyOptions, true> = {
    idempotent: true,
    keyFields: true,
    unconfirmedOn: true,
    releaseOn: true,
    releaseUnconfirmed: true,
    idempotencyScope: true,
    keyExtra: true,
    inFlightWaitMs: true,
    keyTypes: true,
    argNames: true,
};

export const IDEMPOTENCY_OPTIONS = Object.keys(IDEMPOTENCY_OPTION_NAMES) as ReadonlyArray<keyof IdempotencyOptions>;

/** Internal: the option under which govern() hands observe() a tool's checked idempotency settings. */
export const IDEMPOTENCY_SPEC: unique symbol = Symbol('traccia.idempotencySpec');

/** Internal: the option under which govern() hands observe() a tool's checked argNames. */
export const ARG_NAMES: unique symbol = Symbol('traccia.argNames');

/** observe()'s options as govern() passes them. */
export type InternalObserveOptions = ObserveOptions & {
    [IDEMPOTENCY_SPEC]?: IdempotencyConfig;
    [ARG_NAMES]?: readonly string[];
};

const ARG_NAME = /^[A-Za-z_$][\w$]*$/;

/** A tool's checked `argNames`, or undefined when none are set. Throws when they cannot key calls. */
export function resolveArgNames(options: ToolOptions): readonly string[] | undefined {
    const names: unknown = options.argNames;
    if (names == null) return undefined;
    if (!Array.isArray(names) || names.length === 0) {
        throw new TypeError('argNames must be a non-empty array of parameter names');
    }
    const list = Array.from(names as unknown[]);
    for (const name of list) {
        if (typeof name !== 'string' || !ARG_NAME.test(name) || name === '__proto__') {
            throw new TypeError(`argNames: ${JSON.stringify(name)} is not a parameter name`);
        }
    }
    if (new Set(list).size !== list.length) throw new TypeError('argNames must not repeat a name');
    if (spanTypeOf(options) !== 'tool') throw new Error("argNames requires asType 'tool'");
    return Object.freeze(list as string[]);
}

export const DEFAULT_IN_FLIGHT_WAIT_MS = 30_000;

/**
 * Decorator/Wrapper to create spans around functions.
 *
 * Usage:
 * 1. As Method Decorator:
 *    class MyClass {
 *      @observe({ name: 'my-method' })
 *      method() { ... }
 *    }
 *
 * 2. As Function Wrapper:
 *    const protectedFunc = observe({ name: 'my-func' })(originalFunc);
 *
 * Works as a legacy or standard (TC39) method decorator. Idempotency options throw a TypeError:
 * use govern({ asType: 'tool', idempotent: true, ... }).
 */
export function observe(options: ObserveOptions = {}) {
    for (const option of IDEMPOTENCY_OPTIONS) {
        if ((options as Record<string, unknown> | null)?.[option] !== undefined) {
            throw new TypeError(`observe() does not take ${option}: pass it to govern({ asType: 'tool', ... })`);
        }
    }
    const idempotency = (options as InternalObserveOptions | null)?.[IDEMPOTENCY_SPEC];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return function (
        target: any,
        propertyKey?: string | { kind?: unknown; name?: unknown },
        descriptor?: PropertyDescriptor
    ): any {
        // Case 0: TC39 method decorator, called as (method, context).
        if (typeof target === 'function' && propertyKey !== null && typeof propertyKey === 'object') {
            if (propertyKey.kind === 'method') {
                const methodName = typeof propertyKey.name === 'string' ? propertyKey.name : '';
                return createWrapper(target, options, methodName || options.name || 'method', idempotency);
            }
            if (idempotency) {
                throw new TypeError(`an idempotent tool decorates methods and functions, not a ${String(propertyKey.kind)}`);
            }
            return target;
        }

        // Case 1: Method Decorator
        if (descriptor && typeof descriptor.value === 'function') {
            const originalMethod = descriptor.value;
            descriptor.value = createWrapper(
                originalMethod,
                options,
                (typeof propertyKey === 'string' ? propertyKey : '') || options.name || 'method',
                idempotency,
            );
            return descriptor;
        }

        // Case 2: Function Wrapper (target is the function itself)
        if (typeof target === 'function' && !propertyKey && !descriptor) {
            return createWrapper(target, options, options.name || target.name || 'function', idempotency);
        }

        // Fallback: an idempotent tool must never run unguarded.
        if (idempotency) {
            throw new TypeError('an idempotent tool could not wrap this target');
        }
        return target;
    };
}

export function spanTypeOf(options: ObserveOptions): string {
    return options.asType || options.as_type || options.type || 'span';
}

type ToolOptions = ObserveOptions & IdempotencyOptions;

// Options that only mean something on an idempotent tool, in the order they are checked.
const NEEDS_IDEMPOTENT: ReadonlyArray<readonly [string, (options: ToolOptions) => boolean]> = [
    ['keyFields requires', (o): boolean => o.keyFields != null],
    ['unconfirmedOn, releaseOn and releaseUnconfirmed require', (o): boolean => o.unconfirmedOn != null || o.releaseOn != null || Boolean(o.releaseUnconfirmed)],
    ['keyTypes requires', (o): boolean => o.keyTypes != null],
    ['inFlightWaitMs requires', (o): boolean => o.inFlightWaitMs != null],
    ['keyExtra requires', (o): boolean => o.keyExtra != null],
    ['idempotencyScope requires', (o): boolean => o.idempotencyScope != null],
];

/** Validates the idempotency options at wrap time; returns the tool's settings, or undefined if not idempotent. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function resolveIdempotency(fn: any, options: ToolOptions): IdempotencyConfig | undefined {
    // A bare string is one field name, as in the Python SDK.
    const raw = options.keyFields as string[] | string | undefined;
    const keyFields = typeof raw === 'string' ? [raw] : raw;
    // Array.from reads every index: every() alone skips the holes of a sparse array.
    if (keyFields != null && (!Array.isArray(keyFields) || !Array.from(keyFields).every((f) => typeof f === 'string'))) {
        throw new Error('keyFields must be an array of field names');
    }
    if (!options.idempotent) {
        for (const [what, isSet] of NEEDS_IDEMPOTENT) {
            if (isSet(options)) throw new Error(`${what} idempotent: true`);
        }
        return undefined;
    }
    if (options.unconfirmedOn != null && typeof options.unconfirmedOn !== 'function') {
        throw new TypeError('unconfirmedOn must be a function: (error) => boolean');
    }
    if (options.releaseOn != null && typeof options.releaseOn !== 'function') {
        throw new TypeError('releaseOn must be a function: (error) => boolean');
    }
    // A promise is not a yes: an async releaseOn would free every failed call.
    if (options.releaseOn != null && (options.releaseOn as { constructor?: { name?: string } }).constructor?.name === 'AsyncFunction') {
        throw new TypeError('releaseOn must return true or false directly, not a promise');
    }
    if (options.unconfirmedOn != null && options.releaseUnconfirmed) {
        throw new Error('pass unconfirmedOn or releaseUnconfirmed: true, not both');
    }
    if (options.keyTypes != null) {
        for (const [name, kind] of Object.entries(options.keyTypes)) {
            if (!KEY_TYPES.includes(kind)) throw new Error(`keyTypes: '${name}' must be 'string', 'number' or 'boolean'`);
        }
    }
    if (options.inFlightWaitMs != null) {
        // A string ('300' from process.env) would be added as text to the deadline.
        const wait: unknown = options.inFlightWaitMs;
        if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
            throw new TypeError('inFlightWaitMs must be a finite number of milliseconds, 0 or more');
        }
    }
    if (options.keyExtra != null) {
        if (typeof options.keyExtra !== 'function') {
            throw new TypeError('keyExtra must be a function: it gets the tool arguments and returns extra key values');
        }
        // The key is needed before the call, so keyExtra cannot wait for anything.
        if ((options.keyExtra as { constructor?: { name?: string } }).constructor?.name === 'AsyncFunction') {
            throw new TypeError('keyExtra must return its values directly, not a promise: an async keyExtra cannot key the call');
        }
    }
    if (options.idempotencyScope != null && options.idempotencyScope !== 'agent' && options.idempotencyScope !== 'workspace') {
        throw new Error("idempotencyScope must be 'agent' or 'workspace'");
    }
    if (spanTypeOf(options) !== 'tool') {
        throw new Error("idempotent requires asType 'tool'");
    }
    if (keyFields != null && keyFields.length === 0) {
        throw new Error('keyFields must name at least one field');
    }
    const argNames = resolveArgNames(options);
    const unnamed = argNames && keyFields?.find((f) => !argNames.includes(f.endsWith('?') ? f.slice(0, -1) : f));
    if (unnamed !== undefined) {
        throw new Error(`keyFields: '${unnamed}' is not in argNames`);
    }
    const kind = fn?.constructor?.name;
    if (kind === 'GeneratorFunction' || kind === 'AsyncGeneratorFunction') {
        throw new TypeError('idempotent tools cannot be generators in v1');
    }
    if (!options.name) {
        // The name is part of the key; a function's own name changes with bundlers and can collide.
        throw new Error("idempotent tools need a name: pass govern({ name: '...' })");
    }
    return {
        keyFields,
        keyTypes: options.keyTypes ?? undefined,
        keyExtra: options.keyExtra || undefined,
        unconfirmedOn: options.unconfirmedOn ?? undefined,
        releaseOn: options.releaseOn ?? undefined,
        releaseUnconfirmed: Boolean(options.releaseUnconfirmed),
        scope: options.idempotencyScope ?? 'agent',
        inFlightWaitMs: options.inFlightWaitMs ?? DEFAULT_IN_FLIGHT_WAIT_MS,
    };
}

// Data properties the MCP SDK's RequestHandlerExtra carries besides its AbortSignal and functions.
const MCP_EXTRA_DATA = new Set(['sessionId', 'requestId', '_meta', 'authInfo', 'requestInfo']);

/** The MCP SDK's RequestHandlerExtra (an AbortSignal beside plumbing only), which keys like no argument. */
function isMcpRequestExtra(value: Record<string, unknown>): boolean {
    if (typeof AbortSignal === 'undefined' || !(value.signal instanceof AbortSignal)) return false;
    return Object.keys(value).every(
        (k) => k === 'signal' || MCP_EXTRA_DATA.has(k) || value[k] === undefined || typeof value[k] === 'function',
    );
}

/** The `context` of Mastra's execute argument, recognised by class instances in `runtimeContext` or `mastra`. */
function mastraInput(value: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!isPlainObject(value.context)) return undefined;
    const plumbing = [value.runtimeContext, value.mastra].some(
        (v) => v !== null && typeof v === 'object' && !isPlainObject(v) && !Array.isArray(v),
    );
    return plumbing ? value.context : undefined;
}

/** The key material: a plain-object first argument, `{}` for none, else `{ args }` up to the first non-primitive. */
function keyArguments(
    args: unknown[],
    config: IdempotencyConfig,
    argNames: readonly string[] | undefined,
    tool: string,
): Record<string, unknown> | Unkeyable {
    try {
        const material = argNames ? namedArguments(args, argNames) : keyedArgument(args, config.keyFields, tool);
        if (material instanceof Unkeyable) return material;
        const coerced = coerceKeyTypes(material, config.keyTypes);
        return isPositional(material) ? markPositional(coerced) : coerced; // a copy keeps the mark
    } catch (error) {
        return unkeyableFrom(error, 'keying arguments'); // e.g. a Proxy trap
    }
}

// Keys a framework puts in the context object it passes after a tool's input (Vercel AI SDK, OpenAI
// Agents, LangChain, MCP), so that object stays out of the key.
const FRAMEWORK_EXTRA_KEYS = new Set([
    'toolCallId', 'toolCall', 'abortSignal', 'signal', 'messages', 'experimental_context',
    'runManager', 'callbacks', 'runId', 'configurable', ...MCP_EXTRA_DATA,
]);

/** Whether an argument after the first is framework plumbing (and the ones after it too), not data. */
function isPlumbing(value: unknown): boolean {
    if (value === undefined || typeof value === 'function') return true;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (!isPlainObject(value)) return true; // a class instance: a run manager, an AbortSignal, a client
    return Object.keys(value).some((k) => FRAMEWORK_EXTRA_KEYS.has(k));
}

/** The arguments after the first that are data: up to the first one that is plumbing. */
function dataArguments(args: unknown[]): unknown[] {
    const end = args.findIndex((a, i) => i > 0 && isPlumbing(a));
    return args.slice(1, end < 0 ? undefined : end);
}

/** Positional arguments by their declared names; plumbing after them is left out, as in keyedArgument. */
function namedArguments(args: unknown[], argNames: readonly string[]): Record<string, unknown> | Unkeyable {
    const named: Record<string, unknown> = {};
    for (let i = 0; i < args.length; i++) {
        if (i < argNames.length) {
            named[argNames[i]] = args[i];
        } else if (isPlumbing(args[i])) {
            break;
        } else {
            return new Unkeyable(`argument ${i + 1} has no name in argNames`);
        }
    }
    return named;
}

const warnedPositional = new Set<string>();

/** A call keyed as `{ args: [...] }`; a Python tool with named parameters keys by name instead. */
function keyedByPosition(tool: string, material: { args: unknown[] }): { args: unknown[] } {
    if (!warnedPositional.has(tool)) {
        warnedPositional.add(tool);
        console.warn(
            `[traccia] idempotent tool '${tool}' takes positional arguments, so its calls key as { args: [...] } ` +
                'and get different keys from a Python tool with named parameters. Pass one object argument, or ' +
                'set argNames to the parameter names.',
        );
    }
    return markPositional(material);
}

/** Test hook: forget which tools were warned about positional keys. */
export function _resetPositionalWarningsForTests(): void {
    warnedPositional.clear();
}

function keyedArgument(args: unknown[], keyFields: string[] | undefined, tool: string): Record<string, unknown> | Unkeyable {
    const first = args[0];
    if (first === undefined || first === null) {
        return {};
    }
    if (isPlainObject(first)) {
        if (isMcpRequestExtra(first)) return {};
        const input = mastraInput(first) ?? first;
        // keyFields name exactly what is keyed; otherwise data after the input is keyed too, so
        // transfer({ to: 'A' }, 10) and transfer({ to: 'A' }, 5000) never share a key.
        const rest = keyFields ? [] : dataArguments(args);
        return rest.length === 0 ? input : keyedByPosition(tool, { args: [input, ...rest] });
    }
    if (keyFields) {
        return new Unkeyable('keyFields needs an object as the first argument, or argNames');
    }
    return keyedByPosition(tool, { args: [first, ...dataArguments(args)] });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createWrapper(fn: any, options: ObserveOptions, defaultName: string, idempotency: IdempotencyConfig | undefined) {
    const argNames = (options as InternalObserveOptions)[ARG_NAMES];
    const params = options.skipArgs && options.skipArgs.length > 0 ? parameterNames(fn) : [];

    /** This call's idempotency under the code config plus the run's dashboard settings; undefined if none. */
    const idempotentCall = (
        span: { setAttribute(key: string, value: unknown): void },
        thisArg: unknown,
        args: unknown[],
        received?: IdempotencyTools,
    ): IdempotentToolCall | undefined => {
        const name = options.name || defaultName;
        const [config, source] = effectiveSpec(idempotency, uiSettings(received ?? idempotencyTools(), name), fn, name);
        if (config === undefined) return undefined;
        span.setAttribute('tool.idempotent', true);
        span.setAttribute('tool.idempotency_source', source);
        if (idempotency !== undefined) span.setAttribute('tool.idempotent_in_code', true);
        const keyExtra = config.keyExtra;
        const material = keyArguments(args, config, argNames, name);
        return {
            config,
            source,
            inCode: idempotency !== undefined,
            refuseGenerators: idempotency !== undefined,
            keyArguments: material instanceof Unkeyable ? material : (missingUiKeyField(config, material, name) ?? material),
            extra: keyExtra ? (): unknown => keyExtra.apply(thisArg, args) : undefined,
        };
    };
    /**
     * Check, run and settle the tool call. When the check answers with the dashboard's settings for
     * the tool (a cold start: it was sent unmarked), key the call with them and check once more;
     * only the check is repeated, never the tool.
     */
    const governTool = async (
        name: string,
        toolArgs: Record<string, unknown>,
        span: { setAttribute(key: string, value: unknown): void },
        thisArg: unknown,
        args: unknown[],
    ): Promise<unknown> => {
        let started = false;
        const run = () => {
            started = true;
            return fn.apply(thisArg, args);
        };
        const call = idempotentCall(span, thisArg, args);
        try {
            return await governedToolCall(name, toolArgs, call, run, call === undefined);
        } catch (error) {
            if (!(error instanceof ToolSettingsReply) || started) throw error;
            storeIdempotencyTools(new Map([...idempotencyTools(), ...error.tools]));
            return governedToolCall(name, toolArgs, idempotentCall(span, thisArg, args, error.tools), run);
        }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return function (this: any, ...args: any[]) {
        const tracer = getTracer('default');
        const name = options.name || defaultName;

        const spanType = spanTypeOf(options);
        const attributes: Record<string, unknown> = {
            ...(options.attributes || {}),
            'span.type': spanType,
        };

        if (options.tags && options.tags.length > 0) {
            attributes['span.tags'] = options.tags;
        }

        // safeStringify: a BigInt or circular argument must not fail the call.
        const capturedArgs = applySkipArgs(args, options.skipArgs, params);
        attributes['function.args'] = (safeStringify(capturedArgs) ?? '').slice(0, 1000);

        if (options.type === 'guardrail') {
            if (options.guardrailName) {
                attributes[ATTR_GUARDRAIL_NAME] = options.guardrailName;
            }
            if (options.guardrailCategory) {
                attributes[ATTR_GUARDRAIL_CATEGORY] = options.guardrailCategory;
            }
        }

        return tracer.startActiveSpan(name, async (span) => {
            for (const [key, value] of Object.entries(attributes)) {
                span.setAttribute(key, value);
            }

            try {
                const toolArgs =
                    args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
                        ? (args[0] as Record<string, unknown>)
                        : { args };
                const result =
                    spanType === 'tool' ? await governTool(name, toolArgs, span, this, args) : await fn.apply(this, args);
                if (spanType === 'tool') {
                    rememberToolResult(name, result, toolArgs);
                }
                noteRetrievalAttributes(span.context?.traceId, span.attributes, spanLocalRootId(span));

                if (spanType === 'guardrail' && typeof result === 'boolean') {
                    span.setAttribute(ATTR_GUARDRAIL_TRIGGERED, result);
                }

                if (!options.skipResult) {
                    try {
                        const resStr = typeof result === 'string' ? result : JSON.stringify(result);
                        span.setAttribute('result', resStr.slice(0, 1000));
                    } catch {
                        span.setAttribute('result', String(result).slice(0, 1000));
                    }
                }

                return result;
            } catch (error) {
                if (error instanceof Error) {
                    span.recordException(error);
                    span.status = SpanStatus.ERROR;
                    if (error.message) {
                        span.statusDescription = error.message;
                    }
                }
                throw error;
            } finally {
                span.end();
            }
        });
    };
}

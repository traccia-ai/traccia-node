/**
 * Model calls sent through the Traccia gateway.
 *
 * The gateway records a span and checks policies for every model call it proxies. When
 * a patched client's base URL is the gateway, the SDK sends the call on with only trace
 * context added: `traceparent` / `tracestate` from the current span, and the run's
 * session, user and environment as `traccia_*` W3C baggage. The call is then recorded
 * and checked once, by the gateway, inside the caller's trace. The run's guardrail summary
 * is still built by the SDK, so the call is passed to the run's span processors with the
 * attributes its SDK span would have had, without recording a span (`gatewayProviderCall`).
 *
 * The gateway is `https://gateway.traccia.ai`, plus the URL set with
 * `init({ gatewayUrl })` or `TRACCIA_GATEWAY_URL` (a self-hosted gateway). A base URL
 * matches when its scheme, host and port are the gateway's and its path is the
 * gateway's path or below it. Anything else, including a base URL that cannot be read,
 * is not the gateway, so the SDK records and checks the call as usual.
 */

import { getConfig, getEnv } from '../config/runtime-config';
import { getCurrentSpan } from '../context/context';
import { W3CTraceContextPropagator } from '../context/propagators';

export const DEFAULT_GATEWAY_URL = 'https://gateway.traccia.ai';
export const GATEWAY_URL_ENV = 'TRACCIA_GATEWAY_URL';

const propagator = new W3CTraceContextPropagator();
let configuredUrl: string | undefined;
let logged = false;

/** Set from init({ gatewayUrl }); wins over TRACCIA_GATEWAY_URL. */
export function setGatewayUrl(url?: string): void {
    configuredUrl = url;
}

/** The URL set with setGatewayUrl(), so a failed init() can put it back. */
export function getGatewayUrl(): string | undefined {
    return configuredUrl;
}

interface Location {
    origin: string;
    /** Path without its trailing slash. */
    path: string;
}

function location(url: unknown): Location | undefined {
    try {
        const parsed = new URL(String(url).trim());
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
            return undefined;
        }
        // URL lower-cases the host and drops a default port, so equal origins compare equal.
        return { origin: `${parsed.protocol}//${parsed.host}`, path: parsed.pathname.replace(/\/+$/, '') };
    } catch {
        return undefined;
    }
}

function gateways(): Location[] {
    const configured = configuredUrl || process.env[GATEWAY_URL_ENV];
    return [DEFAULT_GATEWAY_URL, ...(configured ? [configured] : [])]
        .map(location)
        .filter((loc): loc is Location => loc !== undefined);
}

function client(resource: unknown): { baseURL?: unknown; _options?: { defaultHeaders?: unknown } } | undefined {
    try {
        return (resource as { _client?: ReturnType<typeof client> } | undefined)?._client;
    } catch {
        return undefined;
    }
}

/** Whether `resource` (a provider client's resource, such as `client.chat.completions`) calls the gateway. */
export function isGatewayCall(resource: unknown): boolean {
    const base = location(client(resource)?.baseURL);
    if (!base) {
        return false;
    }
    return gateways().some(
        (gateway) =>
            base.origin === gateway.origin && (base.path === gateway.path || base.path.startsWith(`${gateway.path}/`))
    );
}

type HeaderRecord = Record<string, unknown>;

/**
 * A plain-object copy of request headers, or undefined for a shape that cannot be read.
 * A plain object keeps its `null` (drop the client's default) and `undefined` (keep it)
 * values; several values for one name are joined, as one HTTP header line carries them.
 */
function headerRecord(headers: unknown): HeaderRecord | undefined {
    if (headers === undefined || headers === null) {
        return {};
    }
    if (typeof headers !== 'object') {
        return undefined;
    }
    const proto = Object.getPrototypeOf(headers) as unknown;
    if (proto === Object.prototype || proto === null) {
        const out: HeaderRecord = {};
        for (const [key, value] of Object.entries(headers as HeaderRecord)) {
            out[key] = Array.isArray(value) ? value.join(', ') : value;
        }
        return out;
    }
    try {
        // Headers (any implementation), Map, or [name, value] pairs: Headers joins repeated names.
        const out: HeaderRecord = {};
        new Headers(headers as ConstructorParameters<typeof Headers>[0]).forEach((value, key) => {
            out[key] = value;
        });
        return out;
    } catch {
        return undefined;
    }
}

function findKey(headers: HeaderRecord, name: string): string | undefined {
    return Object.keys(headers).find((key) => key.toLowerCase() === name);
}

function clientHeader(resource: unknown, name: string): unknown {
    try {
        const defaults = headerRecord(client(resource)?._options?.defaultHeaders) ?? {};
        const key = findKey(defaults, name);
        return key ? defaults[key] : undefined;
    } catch {
        return undefined;
    }
}

/** One baggage member, or undefined for a value that cannot be sent (the gateway would drop it too). */
function member(key: string, value: unknown): string | undefined {
    try {
        return `${key}=${encodeURIComponent(String(value))}`;
    } catch {
        return undefined;
    }
}

/**
 * The call's arguments with a copy of its request options that adds trace context and
 * the run's context as baggage. The caller's arguments are not changed.
 *
 * Trace context the caller sends, or sets on the client, is kept. Baggage the caller
 * sends, or sets on the client, is kept ahead of the SDK's members, so the caller's
 * `traccia_*` values win. Headers in a shape that cannot be read are sent unchanged.
 */
export function gatewayArgs(resource: unknown, args: unknown[]): unknown[] {
    const options = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as { headers?: unknown };
    const headers = headerRecord(options.headers);
    if (headers === undefined) {
        return args;
    }

    const has = (name: string): boolean => {
        const key = findKey(headers, name);
        return (key !== undefined && headers[key] !== undefined) || clientHeader(resource, name) !== undefined;
    };
    const span = getCurrentSpan();
    if (span?.context && !has('traceparent') && !has('tracestate')) {
        const injected: Record<string, string> = {};
        propagator.inject(span.context, injected);
        Object.assign(headers, injected);
    }

    const config = getConfig();
    const context: Array<[string, unknown]> = [
        ['traccia_session_id', config.sessionId],
        ['traccia_user_id', config.userId],
        ['traccia_environment', getEnv()],
    ];
    const members = context
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => member(key, value))
        .filter((m): m is string => m !== undefined);
    if (members.length > 0) {
        const key = findKey(headers, 'baggage');
        // undefined keeps the client's default baggage; null drops it, as in the provider SDKs.
        const existing = key !== undefined && headers[key] !== undefined ? headers[key] : clientHeader(resource, 'baggage');
        if (key !== undefined) {
            delete headers[key];
        }
        if (typeof existing === 'string' && existing.trim()) {
            members.unshift(existing.trim());
        }
        headers.baggage = members.join(',');
    }

    if (!logged && config.debug) {
        logged = true;
        console.debug(
            'Traccia: model calls to the Traccia gateway are recorded and policy-checked by the gateway; ' +
                'the SDK adds trace context only.'
        );
    }
    return [args[0], { ...options, headers }, ...args.slice(2)];
}

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument --
   fetch's input, init and response are untyped here: the SDK builds without DOM types. */
/**
 * Policy checks on outbound HTTP requests (TRC-307 Environment Boundary).
 *
 * With `checkOutboundHttp: true` on init() (or TRACCIA_CHECK_OUTBOUND_HTTP=1),
 * every `fetch` an agent makes inside govern() is checked before it is sent, as
 * an `http_request` action. An Environment Boundary policy can then stop an
 * agent outside production from calling a production URL, even when the call is
 * not a governed tool.
 *
 * Every redirect hop is checked: a request that follows redirects is sent with
 * `redirect: 'manual'`, and each Location is checked before it is requested.
 * A request with `redirect: 'manual'` or `'error'` is checked once, as the caller
 * handles redirects. Requests to Traccia itself are never checked. A deny throws
 * AgentBlockedError and a held approval ApprovalPending before anything is sent.
 *
 * Redirects follow the fetch spec: the effective request (a Request's method,
 * headers, body, credentials, signal and other options, with init on top) is
 * carried to every hop. 307/308 resend the method and body (a stream body is
 * buffered once so it can be resent); 303, and 301/302 after a POST, continue as
 * GET without a body or body headers; Authorization, Cookie and
 * Proxy-Authorization are dropped when the origin changes. The final response
 * reports the final URL and `redirected: true`, as a native fetch would.
 *
 * The effective request is built as fetch builds it, with `new Request(input, init)`:
 * headers in init replace a Request's headers instead of adding to them.
 *
 * Only the destination is sent for the check: scheme, host, port and path. User
 * names, passwords, query strings and fragments never leave the process. With it
 * goes `request_fingerprint`: an HMAC-SHA256, keyed with the SDK's API key, of the
 * method, the full URL (query kept, user info and fragment removed) and a SHA-256
 * of the body (`none` without one, `unhashed` when it cannot be read without being
 * consumed). It is opaque to Traccia and binds an approval to the exact request.
 */

import { createHash, createHmac } from 'crypto';
import { resolveClientCredentials } from '../config/client-config';
import { pepEnabled } from '../config/runtime-config';
import { checkPolicy } from './pep';

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STATE_KEY = Symbol.for('traccia.outboundHttp');

interface OutboundState {
  enabled?: boolean;
  patched: boolean;
  originalFetch?: any;
}

function state(): OutboundState {
  const host = globalThis as typeof globalThis & { [STATE_KEY]?: OutboundState };
  if (!host[STATE_KEY]) host[STATE_KEY] = { patched: false };
  return host[STATE_KEY];
}

export function outboundHttpEnabled(): boolean {
  const configured = state().enabled;
  if (configured !== undefined) return configured;
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.TRACCIA_CHECK_OUTBOUND_HTTP || '').trim().toLowerCase());
}

export function setOutboundHttpChecks(value: boolean | undefined): void {
  state().enabled = value;
  if (value) patchOutboundFetch();
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function shouldCheckOutbound(url: string): boolean {
  if (!outboundHttpEnabled() || !pepEnabled()) return false;
  const host = hostOf(url);
  if (!host) return false;
  const { endpoint } = resolveClientCredentials();
  return !(endpoint && hostOf(endpoint) === host);
}

/** scheme://host[:port]/path of a URL: no user info, query or fragment. */
export function sanitizeDestination(url: string): string {
  try {
    const parsed = new URL(url);
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export const NO_BODY = 'none';
export const UNHASHED = 'unhashed';

/** SHA-256 hex of a body's exact bytes, `none` without one, `unhashed` when it cannot be read. */
export function bodyDigest(body: unknown): string {
  if (body === undefined || body === null) return NO_BODY;
  let bytes: Uint8Array | undefined;
  if (typeof body === 'string') bytes = new TextEncoder().encode(body);
  else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
  else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  else if (typeof URLSearchParams === 'function' && body instanceof URLSearchParams) bytes = new TextEncoder().encode(body.toString());
  if (!bytes) return UNHASHED;
  if (bytes.byteLength === 0) return NO_BODY;
  return createHash('sha256').update(bytes).digest('hex');
}

function urlWithoutFragment(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/** Opaque identity of one request, keyed with the API key. Undefined without a key. */
export function requestFingerprint(method: string, url: string, bodyHash: string, apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  const message = [(method || 'GET').toUpperCase(), urlWithoutFragment(url), bodyHash].join('\n');
  return createHmac('sha256', apiKey).update(message, 'utf8').digest('hex');
}

export async function checkOutboundRequest(method: string, url: string, bodyHash: string = UNHASHED): Promise<void> {
  if (!shouldCheckOutbound(url)) return;
  const upper = (method || 'GET').toUpperCase();
  const input: Record<string, string> = { url: sanitizeDestination(url), method: upper };
  const fingerprint = requestFingerprint(upper, url, bodyHash, resolveClientCredentials().apiKey);
  if (fingerprint) input.request_fingerprint = fingerprint;
  await checkPolicy({
    action: { type: 'http_request', name: 'http_request', method: upper },
    context: { input },
  });
}

type AnyInit = Record<string, any> | undefined;

function describe(input: any, init: AnyInit): { url: string; method: string } {
  if (typeof input === 'string') return { url: input, method: String(init?.method || 'GET') };
  if (input && typeof input === 'object' && 'url' in input) {
    return { url: String(input.url), method: String(init?.method || input.method || 'GET') };
  }
  return { url: String(input), method: String(init?.method || 'GET') };
}

const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];
// Request-body-header names (fetch spec): dropped when a redirect turns the request into a GET.
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
// RequestInit options a Request carries besides method, headers and body.
const REQUEST_OPTIONS = ['credentials', 'mode', 'cache', 'referrer', 'referrerPolicy', 'integrity', 'keepalive', 'signal'];
// A Request reports these when nobody set them: not worth carrying.
const REQUEST_DEFAULTS: Record<string, unknown> = {
  credentials: 'same-origin',
  mode: 'cors',
  cache: 'default',
  referrer: 'about:client',
  referrerPolicy: '',
  integrity: '',
  keepalive: false,
};

function isRequest(input: any): boolean {
  return Boolean(input && typeof input === 'object' && typeof input.url === 'string' && typeof input.clone === 'function');
}

/** Headers as a lowercase record, later sources on top (a Request's, then init's). */
function mergedHeaders(...sources: unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of sources) {
    if (!source) continue;
    if (typeof (source as { forEach?: unknown }).forEach === 'function' && !Array.isArray(source)) {
      (source as { forEach(cb: (value: string, key: string) => void): void }).forEach((value, key) => {
        out[key.toLowerCase()] = value;
      });
    } else if (Array.isArray(source)) {
      for (const pair of source as unknown[][]) out[String(pair[0]).toLowerCase()] = String(pair[1]);
    } else if (typeof source === 'object') {
      for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
        if (value !== undefined) out[key.toLowerCase()] = String(value);
      }
    }
  }
  return out;
}

function withoutHeaders(headers: Record<string, string>, names: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !names.includes(key)));
}

function isStream(body: any): boolean {
  return Boolean(
    body && typeof body === 'object' && (typeof body.getReader === 'function' || typeof body[Symbol.asyncIterator] === 'function'),
  );
}

/** A body that can be sent more than once: a stream is read into memory once. */
async function replayableBody(body: any): Promise<any> {
  if (!isStream(body)) return body;
  const ResponseCtor = (globalThis as any).Response;
  if (typeof body.getReader === 'function' && typeof ResponseCtor === 'function') {
    return new Uint8Array(await new ResponseCtor(body).arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) {
    chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** init with a stream body read into memory, so it can be resent (and hashed). */
async function replayableInit(init: AnyInit): Promise<AnyInit> {
  if (!init || !('body' in init) || !isStream(init.body)) return init;
  return { ...init, body: await replayableBody(init.body) };
}

/**
 * What fetch(input, init) sends, as one RequestInit that can be resent at every hop. Built
 * with `new Request(input, init)`, as fetch builds it: init's headers replace a Request's.
 */
async function effectiveRequest(input: any, init: AnyInit, method: string): Promise<Record<string, any>> {
  const RequestCtor = (globalThis as any).Request;
  if (typeof RequestCtor === 'function') {
    let built: any;
    try {
      built = new RequestCtor(input, init);
    } catch {
      built = undefined; // a used Request or an exotic input: read it by hand below
    }
    if (built) {
      const out: Record<string, any> = { method, headers: mergedHeaders(built.headers) };
      for (const key of REQUEST_OPTIONS) {
        const value = built[key];
        if (value !== undefined && value !== REQUEST_DEFAULTS[key]) out[key] = value;
      }
      if (built.body != null && method !== 'GET' && method !== 'HEAD') {
        out.body = new Uint8Array(await built.arrayBuffer());
      }
      return out;
    }
  }
  return effectiveRequestByHand(input, init, method);
}

async function effectiveRequestByHand(input: any, init: AnyInit, method: string): Promise<Record<string, any>> {
  const request = isRequest(input) ? input : undefined;
  const options: Record<string, any> = {};
  for (const key of REQUEST_OPTIONS) {
    if (init && key in init) options[key] = init[key];
    else if (request && request[key] !== undefined && request[key] !== REQUEST_DEFAULTS[key]) options[key] = request[key];
  }
  // A Request always has a signal: it is carried, so aborting the original aborts every hop.
  let body: any;
  if (init && 'body' in init) body = init.body;
  else if (request && request.body != null && method !== 'GET' && method !== 'HEAD') {
    body = new Uint8Array(await request.clone().arrayBuffer());
  }
  body = await replayableBody(body);
  // As new Request(input, init): headers in init replace the Request's, they are not merged.
  const headers = init && init.headers !== undefined ? mergedHeaders(init.headers) : mergedHeaders(request?.headers);
  const out: Record<string, any> = { ...options, method, headers };
  if (body !== undefined && body !== null) out.body = body;
  return out;
}

function markRedirected(response: any, url: string): any {
  try {
    Object.defineProperty(response, 'url', { value: url, configurable: true });
    Object.defineProperty(response, 'redirected', { value: true, configurable: true });
  } catch {
    /* a frozen or exotic response: leave it as it is */
  }
  return response;
}

/** The body hash of a request sent as it is (no redirect handling), without consuming it. */
async function bodyHashOf(input: any, init: AnyInit, method: string): Promise<string> {
  if (method === 'GET' || method === 'HEAD') return NO_BODY;
  if (init && 'body' in init) return isStream(init.body) ? UNHASHED : bodyDigest(init.body);
  if (!isRequest(input) || input.body == null) return NO_BODY;
  try {
    return bodyDigest(new Uint8Array(await input.clone().arrayBuffer()));
  } catch {
    return UNHASHED;
  }
}

/** fetch with a policy check before each hop. */
export function guardFetch(originalFetch: any) {
  return async function checkedFetch(input: any, init?: AnyInit): Promise<any> {
    const first = describe(input, init);
    if (!shouldCheckOutbound(first.url)) {
      return originalFetch(input, init);
    }
    const redirect = init?.redirect ?? (input && typeof input === 'object' ? input.redirect : undefined) ?? 'follow';
    let method = first.method.toUpperCase();
    if (redirect !== 'follow') {
      await checkOutboundRequest(method, first.url, await bodyHashOf(input, init, method));
      return originalFetch(input, init);
    }
    let url = first.url;
    let request = await effectiveRequest(input, await replayableInit(init), method);
    await checkOutboundRequest(method, url, bodyDigest(request.body));
    for (let hop = 0; ; hop += 1) {
      const response = await originalFetch(url, { ...request, redirect: 'manual' });
      const location = response?.headers?.get?.('location');
      if (!REDIRECT_STATUSES.has(response?.status) || !location) {
        return hop > 0 ? markRedirected(response, url) : response;
      }
      if (hop >= MAX_REDIRECTS) {
        throw new TypeError('fetch failed: too many redirects');
      }
      const target = new URL(String(location), url).toString();
      const status = response.status as number;
      // 303 (except HEAD), and 301/302 after a POST, continue as GET without a body (fetch spec).
      const toGet = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
      if (toGet) method = 'GET';
      await checkOutboundRequest(method, target, toGet ? NO_BODY : bodyDigest(request.body));
      try { await response.body?.cancel?.(); } catch { /* already consumed */ }
      let headers: Record<string, string> = request.headers;
      const next: Record<string, any> = { ...request, method };
      if (toGet) {
        delete next.body;
        headers = withoutHeaders(headers, BODY_HEADERS);
      }
      if (new URL(target).origin !== new URL(url).origin) {
        // Never forward credentials to another origin.
        headers = withoutHeaders(headers, CREDENTIAL_HEADERS);
      }
      next.headers = headers;
      url = target;
      request = next;
    }
  };
}

/** Wrap globalThis.fetch with the checks. Safe to call twice. */
export function patchOutboundFetch(): boolean {
  const s = state();
  if (s.patched) return true;
  const host = globalThis as any;
  if (typeof host.fetch !== 'function') return false;
  s.originalFetch = host.fetch;
  host.fetch = guardFetch(host.fetch);
  s.patched = true;
  return true;
}

export function _unpatchOutboundFetchForTests(): void {
  const s = state();
  if (s.patched) (globalThis as any).fetch = s.originalFetch;
  s.patched = false;
  s.enabled = undefined;
}

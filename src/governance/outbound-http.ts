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
 * handles redirects. A deny throws AgentBlockedError and a held approval
 * ApprovalPending before anything is sent.
 *
 * Only the SDK's own traffic is exempt (policy checks, settles, prompt and eval
 * runtime calls, OTLP export), marked with asSdkTraffic() while it is sent. The
 * exemption is not by hostname: an agent's own call to the Traccia host, on any
 * port or path, is checked like any other. The mark also keeps a policy check
 * from checking itself.
 *
 * Redirects follow the fetch spec: the effective request (a Request's method,
 * headers, body, credentials, signal and other options, with init on top, and init
 * options a Request does not keep, such as Node's `dispatcher`) is carried to every
 * hop. 307/308 resend the method and body; 303, and 301/302 after a POST, continue
 * as GET without a body or body headers; Authorization, Cookie and
 * Proxy-Authorization are dropped when the origin changes. The final response
 * reports the final URL and `redirected: true`, as a native fetch would.
 *
 * A body is never read before the check. A body already in memory (string, bytes,
 * URLSearchParams, Blob, FormData) is hashed and resent from memory. A stream body,
 * and a Request's body (always a stream), is checked as `unhashed`, then read only
 * as fetch sends it. A copy of at most REPLAY_LIMIT_BYTES is kept to resend it on a
 * 307/308; a larger body, or one the server answered before it was fully sent, fails
 * closed on such a redirect (TypeError, nothing sent to the new destination), as
 * native fetch fails for any stream. Aborting the signal stops the upload and
 * cancels the caller's stream.
 *
 * The effective request is built as fetch builds it, with `new Request(input, init)`:
 * headers in init replace a Request's headers instead of adding to them.
 *
 * Only the destination is sent for the check: scheme, host, port and path. User
 * names, passwords, query strings and fragments never leave the process. With it
 * goes `request_fingerprint`: an HMAC-SHA256, keyed with the SDK's API key, of the
 * method, the full URL (query kept, user info and fragment removed) and a SHA-256
 * of the body (`none` without one). It is opaque to Traccia and binds an approval
 * to the exact request.
 *
 * A stream body is not read before the check, so its bytes cannot be bound. Its
 * fingerprint mixes in a fresh random nonce (`unhashed:<16 random bytes hex>`), so
 * it never matches another request: an approval for a streamed body is never
 * reused, and a retry needs a new approval (fail closed). The check still gets the
 * destination and method. To retry an approved call, send the body as a string,
 * bytes, Blob or URLSearchParams, not a stream. FormData is hashed too, but each
 * FormData gets its own random multipart boundary, so build the retry from the same
 * serialized bytes. A 307/308 hop resent from the bounded copy has known bytes and
 * gets the usual, deterministic fingerprint.
 */

import { createHash, createHmac, randomBytes } from 'crypto';
import { resolveClientCredentials } from '../config/client-config';
import { pepEnabled } from '../config/runtime-config';
import { isSdkTraffic } from '../context/sdk-traffic';
import { checkPolicy } from './pep';

const MAX_REDIRECTS = 20;
/** A streamed body keeps a copy of at most this many bytes, to resend it on a 307 or 308. */
export const REPLAY_LIMIT_BYTES = 1024 * 1024;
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

/** The checkOutboundHttp setting as init() left it (undefined: follow the environment variable). */
export function snapshotOutboundHttpChecks(): boolean | undefined {
  return state().enabled;
}

/**
 * Put back a setting copied with snapshotOutboundHttpChecks(), so a failed init() does not leave
 * its checkOutboundHttp behind. fetch stays patched; the patch checks this setting on every call.
 */
export function restoreOutboundHttpChecks(value: boolean | undefined): void {
  state().enabled = value;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether fetch(url) is checked now: checks on, inside govern(), and not the SDK's own traffic. */
export function shouldCheckOutbound(url: string): boolean {
  if (!outboundHttpEnabled() || !pepEnabled() || isSdkTraffic()) return false;
  return hostOf(url) !== undefined;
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

/**
 * Opaque identity of one request, keyed with the API key. Undefined without a key.
 * An `unhashed` body gets a fresh nonce: its fingerprint never matches another request,
 * so an approval for it cannot be reused.
 */
export function requestFingerprint(method: string, url: string, bodyHash: string, apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  const bodyPart = bodyHash === UNHASHED ? `${UNHASHED}:${randomBytes(16).toString('hex')}` : bodyHash;
  const message = [(method || 'GET').toUpperCase(), urlWithoutFragment(url), bodyPart].join('\n');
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

/** A body already in memory that fetch can send again as it is, and bodyDigest() can hash. */
function digestible(body: any): boolean {
  return (
    typeof body === 'string' ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    (typeof URLSearchParams === 'function' && body instanceof URLSearchParams)
  );
}

// init options fetch reads that a Request does not keep, such as Node's `dispatcher` (proxies,
// custom TLS): carried from init to every hop as they are.
const INIT_HANDLED = new Set(['method', 'headers', 'body', 'redirect', 'duplex', ...REQUEST_OPTIONS]);

function extraInitOptions(init: AnyInit): Record<string, any> {
  const out: Record<string, any> = {};
  if (!init) return out;
  for (const [key, value] of Object.entries(init)) {
    if (!INIT_HANDLED.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * One request as it is resent at every hop: its options (method, headers, signal, dispatcher
 * and the rest), and either a body in memory or a stream that has not been read yet.
 */
interface Prepared {
  options: Record<string, any>;
  body?: any;
  stream?: any;
}

/**
 * What fetch(input, init) sends. Built with `new Request(input, init)`, as fetch builds it:
 * init's headers replace a Request's. A stream body, and a Request's body (always a stream),
 * are not read here: the destination is checked first.
 */
async function effectiveRequest(input: any, init: AnyInit, method: string): Promise<Prepared> {
  const RequestCtor = (globalThis as any).Request;
  let built: any;
  if (typeof RequestCtor === 'function') {
    try {
      built = new RequestCtor(input, init);
    } catch {
      built = undefined; // a used Request or an exotic input: read it by hand below
    }
  }
  if (!built) return effectiveRequestByHand(input, init, method);
  const options: Record<string, any> = { ...extraInitOptions(init), method, headers: mergedHeaders(built.headers) };
  for (const key of REQUEST_OPTIONS) {
    const value = built[key];
    if (value !== undefined && value !== REQUEST_DEFAULTS[key]) options[key] = value;
  }
  const prepared: Prepared = { options };
  if (built.body == null || method === 'GET' || method === 'HEAD') return prepared;
  const source = init && 'body' in init ? init.body : undefined;
  if (source != null && digestible(source)) prepared.body = source;
  // Blob or FormData: already in memory, serialized once to match the content-type it set.
  else if (source != null && !isStream(source)) prepared.body = new Uint8Array(await built.arrayBuffer());
  else prepared.stream = built.body;
  return prepared;
}

function effectiveRequestByHand(input: any, init: AnyInit, method: string): Prepared {
  const request = isRequest(input) ? input : undefined;
  const options: Record<string, any> = extraInitOptions(init);
  for (const key of REQUEST_OPTIONS) {
    if (init && key in init) options[key] = init[key];
    else if (request && request[key] !== undefined && request[key] !== REQUEST_DEFAULTS[key]) options[key] = request[key];
  }
  // A Request always has a signal: it is carried, so aborting the original aborts every hop.
  // As new Request(input, init): headers in init replace the Request's, they are not merged.
  const headers = init && init.headers !== undefined ? mergedHeaders(init.headers) : mergedHeaders(request?.headers);
  const prepared: Prepared = { options: { ...options, method, headers } };
  if (method === 'GET' || method === 'HEAD') return prepared;
  if (init && 'body' in init) {
    if (isStream(init.body)) prepared.stream = init.body;
    else if (init.body != null) prepared.body = init.body;
  } else if (request && request.body != null) {
    prepared.stream = request.body;
  }
  return prepared;
}

function toBytes(chunk: any): Uint8Array {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return new Uint8Array(chunk);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** What a streamed body sent so far: a copy of its bytes while they fit in REPLAY_LIMIT_BYTES. */
interface Recorder {
  chunks: Uint8Array[];
  size: number;
  complete: boolean;
  overflow: boolean;
  cancel(reason?: unknown): Promise<void>;
}

/**
 * The stream as it is sent, read only as fetch pulls it. A copy is kept while the bytes sent
 * fit in REPLAY_LIMIT_BYTES, so a 307/308 can resend it; past that the copy is dropped.
 * Cancelling the sent body (fetch does on abort) cancels the source.
 */
function recordingBody(source: any): { body: any; recorder: Recorder } {
  const reader = typeof source.getReader === 'function' ? source.getReader() : undefined;
  const iterator = reader ? undefined : source[Symbol.asyncIterator]();
  const next = (): Promise<{ value?: any; done?: boolean }> => (reader ? reader.read() : iterator.next());
  const recorder: Recorder = {
    chunks: [],
    size: 0,
    complete: false,
    overflow: false,
    cancel: async (reason?: unknown) => {
      try {
        if (reader) await reader.cancel(reason);
        else await iterator.return?.();
      } catch {
        /* already closed */
      }
    },
  };
  const take = (value: any): Uint8Array => {
    const bytes = toBytes(value);
    if (!recorder.overflow) {
      recorder.size += bytes.byteLength;
      if (recorder.size > REPLAY_LIMIT_BYTES) {
        recorder.overflow = true;
        recorder.chunks = [];
      } else {
        recorder.chunks.push(bytes.slice());
      }
    }
    return bytes;
  };
  const ReadableStreamCtor = (globalThis as any).ReadableStream;
  if (typeof ReadableStreamCtor === 'function') {
    const body = new ReadableStreamCtor({
      async pull(controller: any): Promise<void> {
        const { value, done } = await next();
        if (done) {
          recorder.complete = true;
          controller.close();
        } else {
          controller.enqueue(take(value));
        }
      },
      cancel: (reason: unknown) => recorder.cancel(reason),
    });
    return { body, recorder };
  }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { value, done } = await next();
      if (done) {
        recorder.complete = true;
        return;
      }
      yield take(value);
    }
  }
  return { body: chunks(), recorder };
}

function throwIfAborted(signal: any): void {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  throw signal.reason ?? new Error('This operation was aborted');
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

/**
 * The body hash of a request sent as it is (no redirect handling). Nothing is consumed: a
 * Blob is read but stays usable; a stream or a Request's body is not read.
 */
async function bodyHashOf(input: any, init: AnyInit, method: string): Promise<string> {
  if (method === 'GET' || method === 'HEAD') return NO_BODY;
  const BlobCtor = (globalThis as any).Blob;
  if (init && typeof BlobCtor === 'function' && init.body instanceof BlobCtor) {
    return bodyDigest(new Uint8Array(await init.body.arrayBuffer()));
  }
  if (init && 'body' in init) return isStream(init.body) ? UNHASHED : bodyDigest(init.body);
  if (!isRequest(input) || input.body == null) return NO_BODY;
  return UNHASHED; // a Request's body is a stream: it is not read before the check
}

/** fetch with a policy check before each hop. */
export function guardFetch(originalFetch: any) {
  return async function checkedFetch(input: any, init?: AnyInit): Promise<any> {
    const first = describe(input, init);
    // Off, outside govern(), the SDK's own traffic, or not a network URL: no hop can need a check.
    if (!outboundHttpEnabled() || !pepEnabled() || isSdkTraffic() || !hostOf(first.url)) {
      return originalFetch(input, init);
    }
    const redirect = init?.redirect ?? (input && typeof input === 'object' ? input.redirect : undefined) ?? 'follow';
    let method = first.method.toUpperCase();
    if (redirect !== 'follow') {
      await checkOutboundRequest(method, first.url, await bodyHashOf(input, init, method));
      return originalFetch(input, init);
    }
    let url = first.url;
    const prepared = await effectiveRequest(input, init, method);
    let request = prepared.options;
    let body = prepared.body;
    let stream = prepared.stream;
    let recorder: Recorder | undefined;
    for (let hop = 0; ; hop += 1) {
      throwIfAborted(request.signal);
      await checkOutboundRequest(method, url, stream ? UNHASHED : bodyDigest(body));
      const sent: Record<string, any> = { ...request, redirect: 'manual' };
      if (stream) {
        ({ body: sent.body, recorder } = recordingBody(stream));
        sent.duplex = 'half';
        stream = undefined;
      } else if (body !== undefined) {
        sent.body = body;
      }
      let response: any;
      try {
        response = await originalFetch(url, sent);
      } catch (error) {
        // Aborted or failed: stop reading the caller's stream (fetch does not always cancel it).
        if (recorder && !recorder.complete) await recorder.cancel(error);
        throw error;
      }
      const location = response?.headers?.get?.('location');
      if (!REDIRECT_STATUSES.has(response?.status) || !location) {
        return hop > 0 ? markRedirected(response, url) : response;
      }
      if (hop >= MAX_REDIRECTS) {
        throw new TypeError('fetch failed: too many redirects');
      }
      const target = new URL(String(location), url).toString();
      const status = response.status as number;
      try { await response.body?.cancel?.(); } catch { /* already consumed */ }
      // 303 (except HEAD), and 301/302 after a POST, continue as GET without a body (fetch spec).
      const toGet = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
      let headers: Record<string, string> = request.headers;
      if (toGet) {
        method = 'GET';
        body = undefined;
        headers = withoutHeaders(headers, BODY_HEADERS);
        if (recorder && !recorder.complete) await recorder.cancel();
        recorder = undefined;
      } else if (recorder) {
        // The body is resent: a streamed body only from a complete copy. Fail closed otherwise,
        // before the next destination is checked or sent anything (native fetch never resends a stream).
        if (!recorder.complete || recorder.overflow) {
          await recorder.cancel();
          throw new TypeError(
            `fetch failed: a streamed request body over ${REPLAY_LIMIT_BYTES} bytes, or not fully sent, cannot be resent on a ${status} redirect`,
          );
        }
        body = concat(recorder.chunks);
        recorder = undefined;
      }
      if (new URL(target).origin !== new URL(url).origin) {
        // Never forward credentials to another origin.
        headers = withoutHeaders(headers, CREDENTIAL_HEADERS);
      }
      request = { ...request, method, headers };
      url = target;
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

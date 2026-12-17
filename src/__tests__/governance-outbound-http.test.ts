import * as http from 'http';
import { AgentBlockedError, ApprovalPending } from '../governance/policy';
import { runIdentity } from '../config/runtime-config';
import * as pep from '../governance/pep';
import { asSdkTraffic } from '../context/sdk-traffic';
import {
  _unpatchOutboundFetchForTests,
  guardFetch,
  outboundHttpEnabled,
  patchOutboundFetch,
  REPLAY_LIMIT_BYTES,
  setOutboundHttpChecks,
  sanitizeDestination,
  shouldCheckOutbound,
} from '../governance/outbound-http';

jest.mock('../config/config', () => ({
  loadConfig: jest.fn(() => ({
    tracing: { api_key: 'test-key', endpoint: 'https://app.traccia.ai/v1/traces' },
  })),
  findConfigFile: jest.fn(),
}));

const PROD = 'https://api.prod.example.com/admin';

type Hop = { status: number; location?: string };

function fakeFetch(hops: Record<string, Hop>) {
  const sent: { url: string; init: Record<string, unknown> | undefined }[] = [];
  const fn = jest.fn(async (input: unknown, init?: Record<string, unknown>) => {
    const url = typeof input === 'string' ? input : String((input as { url: string }).url);
    sent.push({ url, init });
    const hop = hops[url] || { status: 200 };
    return {
      status: hop.status,
      headers: { get: (name: string) => (name === 'location' ? hop.location ?? null : null) },
      body: { cancel: jest.fn() },
    };
  });
  return { fn, sent };
}

function governed<T>(fn: () => Promise<T>): Promise<T> {
  return runIdentity({ agentId: 'support', pepEnabled: true }, fn) as Promise<T>;
}

function checks(opts: { deny?: string; queue?: string } = {}) {
  const seen: [string, string][] = [];
  jest.spyOn(pep, 'checkPolicy').mockImplementation(async ({ action, context }) => {
    const input = (context as { input: { url: string } }).input;
    seen.push([String(action.method), input.url]);
    if (opts.queue && input.url.includes(opts.queue)) throw new ApprovalPending('held', { approvalId: 'a1' });
    if (opts.deny && input.url.includes(opts.deny)) throw new AgentBlockedError('denied by Environment Boundary');
    return { effect: 'allow', would_have: false };
  });
  return seen;
}

describe('outbound HTTP policy checks', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    setOutboundHttpChecks(true);
  });
  afterEach(() => {
    _unpatchOutboundFetchForTests();
    delete process.env.TRACCIA_CHECK_OUTBOUND_HTTP;
  });

  it('is off by default and only inside govern()', async () => {
    setOutboundHttpChecks(undefined);
    expect(outboundHttpEnabled()).toBe(false);
    process.env.TRACCIA_CHECK_OUTBOUND_HTTP = '1';
    expect(outboundHttpEnabled()).toBe(true);
    expect(shouldCheckOutbound(PROD)).toBe(false);
    await governed(async () => expect(shouldCheckOutbound(PROD)).toBe(true));
  });

  it('skips only SDK traffic, not the Traccia hostname', async () => {
    await governed(async () => {
      // The agent's own calls to the Traccia host are checked: same origin, another port, another path.
      expect(shouldCheckOutbound('https://app.traccia.ai/api/v1/policy/check')).toBe(true);
      expect(shouldCheckOutbound('https://app.traccia.ai:8443/admin')).toBe(true);
      expect(shouldCheckOutbound('https://app.traccia.ai/other-service')).toBe(true);
      // The SDK's own requests are not.
      await asSdkTraffic(async () => expect(shouldCheckOutbound('https://app.traccia.ai/api/v1/policy/check')).toBe(false));
    });
  });

  it('checks user fetches to the Traccia host on the same origin and on another port', async () => {
    const seen = checks({ deny: ':8443' });
    const { fn, sent } = fakeFetch({});
    await governed(async () => {
      await guardFetch(fn)('https://app.traccia.ai/api/v1/prompts');
      await expect(guardFetch(fn)('https://app.traccia.ai:8443/admin')).rejects.toBeInstanceOf(AgentBlockedError);
    });
    expect(seen).toEqual([
      ['GET', 'https://app.traccia.ai/api/v1/prompts'],
      ['GET', 'https://app.traccia.ai:8443/admin'],
    ]);
    expect(sent.map((s) => s.url)).toEqual(['https://app.traccia.ai/api/v1/prompts']);
  });

  it('passes SDK traffic through unchecked and untouched', async () => {
    const seen = checks({ deny: 'traccia.ai' });
    const { fn, sent } = fakeFetch({});
    const init = { method: 'POST', body: 'x' };
    await governed(() => asSdkTraffic(() => guardFetch(fn)('https://app.traccia.ai/api/v1/policy/check', init)));
    expect(seen).toEqual([]);
    expect(sent).toEqual([{ url: 'https://app.traccia.ai/api/v1/policy/check', init }]);
  });

  it('a policy check sent through the patched fetch is not checked again (no recursion)', async () => {
    _unpatchOutboundFetchForTests(); // beforeEach patched the real fetch: patch the fake one instead
    const underlying = fakeFetch({});
    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = underlying.fn;
    const posts: string[] = [];
    pep._setPepHttpClientForTests({
      post: async (url: string, data: unknown) => {
        posts.push(url);
        // As if axios used the fetch adapter: the check goes through the patched global fetch.
        await globalThis.fetch(url, { method: 'POST', body: JSON.stringify(data) });
        return { status: 200, data: { effect: 'allow', would_have: false } };
      },
    } as any);
    try {
      setOutboundHttpChecks(true);
      await governed(() => globalThis.fetch('https://app.traccia.ai:8443/admin'));
    } finally {
      _unpatchOutboundFetchForTests();
      (globalThis as any).fetch = originalFetch;
      pep._resetPepStateForTests();
    }
    expect(posts).toEqual(['https://app.traccia.ai/api/v1/policy/check']);
    expect(underlying.sent.map((s) => s.url)).toEqual(['https://app.traccia.ai/api/v1/policy/check', 'https://app.traccia.ai:8443/admin']);
  });

  it('denies before sending', async () => {
    const seen = checks({ deny: 'prod.example.com' });
    const { fn, sent } = fakeFetch({});
    await governed(async () => {
      await expect(guardFetch(fn)(PROD)).rejects.toBeInstanceOf(AgentBlockedError);
    });
    expect(seen).toEqual([['GET', PROD]]);
    expect(sent).toEqual([]);
  });

  it('checks every redirect hop and never sends the denied one', async () => {
    const seen = checks({ deny: 'prod.example.com' });
    const { fn, sent } = fakeFetch({ 'https://safe.example.com/start': { status: 302, location: PROD } });
    await governed(async () => {
      await expect(guardFetch(fn)('https://safe.example.com/start')).rejects.toBeInstanceOf(AgentBlockedError);
    });
    expect(seen.map(([, url]) => url)).toEqual(['https://safe.example.com/start', PROD]);
    expect(sent.map((s) => s.url)).toEqual(['https://safe.example.com/start']);
    expect(sent[0].init?.redirect).toBe('manual');
  });

  it('follows allowed redirects, relative locations, and 303 as GET without a body', async () => {
    const seen = checks();
    const { fn, sent } = fakeFetch({
      'https://safe.example.com/a': { status: 303, location: '/b' },
      'https://safe.example.com/b': { status: 307, location: 'https://other.example.com/c' },
    });
    const response = await governed(() =>
      guardFetch(fn)('https://safe.example.com/a', { method: 'POST', body: 'x', headers: { Authorization: 'Bearer s', 'X-Ok': '1' } }),
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      ['POST', 'https://safe.example.com/a'],
      ['GET', 'https://safe.example.com/b'],
      ['GET', 'https://other.example.com/c'],
    ]);
    expect(sent.map((s) => s.url)).toEqual(['https://safe.example.com/a', 'https://safe.example.com/b', 'https://other.example.com/c']);
    expect(sent[1].init?.body).toBeUndefined();
    // Credentials are not forwarded to another origin.
    expect(sent[2].init?.headers).toEqual({ 'x-ok': '1' });
  });

  it('checks once when the caller handles redirects', async () => {
    const seen = checks();
    const { fn, sent } = fakeFetch({ 'https://safe.example.com/a': { status: 302, location: PROD } });
    const response = await governed(() => guardFetch(fn)('https://safe.example.com/a', { redirect: 'manual' }));
    expect(response.status).toBe(302);
    expect(seen).toEqual([['GET', 'https://safe.example.com/a']]);
    expect(sent).toHaveLength(1);
  });

  it('stops on a held approval', async () => {
    checks({ queue: 'prod.example.com' });
    const { fn, sent } = fakeFetch({});
    await governed(async () => {
      await expect(guardFetch(fn)(PROD)).rejects.toBeInstanceOf(ApprovalPending);
    });
    expect(sent).toEqual([]);
  });

  it('passes through untouched when off or outside govern()', async () => {
    const seen = checks({ deny: 'prod.example.com' });
    const { fn } = fakeFetch({});
    await guardFetch(fn)(PROD);
    setOutboundHttpChecks(false);
    await governed(() => guardFetch(fn)(PROD));
    expect(seen).toEqual([]);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('checks every hop of a user fetch that starts at the Traccia host', async () => {
    const seen = checks({ deny: 'prod.example.com' });
    const traccia = 'https://app.traccia.ai/go';
    const { fn, sent } = fakeFetch({ [traccia]: { status: 302, location: PROD } });
    await governed(async () => {
      await expect(guardFetch(fn)(traccia)).rejects.toBeInstanceOf(AgentBlockedError);
    });
    // The Traccia hop is checked like any other; the denied redirect target is never sent.
    expect(seen).toEqual([['GET', traccia], ['GET', PROD]]);
    expect(sent.map((s) => s.url)).toEqual([traccia]);
    expect(sent[0].init?.redirect).toBe('manual');
  });

  it('keeps the dispatcher (proxy, custom TLS) on the first request and on every redirect', async () => {
    checks();
    const dispatcher = { dispatch: jest.fn() };
    const { fn, sent } = fakeFetch({ 'https://safe.example.com/a': { status: 307, location: 'https://other.example.com/b' } });
    await governed(() => guardFetch(fn)('https://safe.example.com/a', { method: 'POST', body: 'x', dispatcher }));
    expect(sent.map((s) => s.url)).toEqual(['https://safe.example.com/a', 'https://other.example.com/b']);
    expect(sent.map((s) => s.init?.dispatcher)).toEqual([dispatcher, dispatcher]);
  });

  it('stops after too many redirects', async () => {
    checks();
    const hops: Record<string, Hop> = {};
    for (let i = 0; i < 25; i += 1) hops[`https://safe.example.com/${i}`] = { status: 302, location: `/${i + 1}` };
    const { fn } = fakeFetch(hops);
    await governed(async () => {
      await expect(guardFetch(fn)('https://safe.example.com/0')).rejects.toThrow('too many redirects');
    });
  });

  it('patches globalThis.fetch once', () => {
    _unpatchOutboundFetchForTests();
    const original = globalThis.fetch;
    expect(patchOutboundFetch()).toBe(true);
    const patched = globalThis.fetch;
    expect(patched).not.toBe(original);
    expect(patchOutboundFetch()).toBe(true);
    expect(globalThis.fetch).toBe(patched);
    _unpatchOutboundFetchForTests();
    expect(globalThis.fetch).toBe(original);
  });
});

describe('destination sent for the check', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    setOutboundHttpChecks(true);
  });
  afterEach(() => _unpatchOutboundFetchForTests());

  it.each([
    ['https://user:secret@api.prod.example.com:8443/admin/x?token=abc&sig=1#frag', 'https://api.prod.example.com:8443/admin/x'],
    ['https://api.prod.example.com/admin?X-Amz-Signature=abc', 'https://api.prod.example.com/admin'],
    ['http://[2001:db8::1]:8080/p?q=1', 'http://[2001:db8::1]:8080/p'],
    ['HTTPS://API.Example.COM', 'https://api.example.com/'],
    ['not a url', ''],
  ])('sanitizes %s', (url, expected) => {
    expect(sanitizeDestination(url)).toBe(expected);
  });

  it('sends only scheme, host, port and path to the policy check', async () => {
    const seen = checks();
    const { fn } = fakeFetch({});
    await governed(() => guardFetch(fn)('https://bob:pw@api.prod.example.com/admin?token=abc#x', { method: 'POST' }));
    expect(seen).toEqual([['POST', 'https://api.prod.example.com/admin']]);
  });
});

type Seen = { method: string; path: string; body: string; headers: Record<string, string | string[] | undefined> };

/** Two local origins: `a` redirects as its path says, `b` is another origin. */
async function servers(): Promise<{ a: string; b: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  let bUrl = '';
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString();
    });
    req.on('end', () => {
      seen.push({ method: String(req.method), path: String(req.url), body, headers: req.headers });
      const m = /^\/redirect\/(\d{3})\/(same|other)/.exec(String(req.url));
      if (m) {
        res.writeHead(Number(m[1]), { location: m[2] === 'same' ? '/final' : `${bUrl}/final` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-final': 'yes' });
      res.end(JSON.stringify({ method: req.method, body }));
    });
  };
  const listen = (s: http.Server) =>
    new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as { port: number }).port)));
  const sa = http.createServer(handler);
  const sb = http.createServer(handler);
  const a = `http://127.0.0.1:${await listen(sa)}`;
  // Same loopback address, another port: still another origin. Not `localhost`, which Node 18
  // resolves to ::1 first while the server listens on 127.0.0.1.
  bUrl = `http://127.0.0.1:${await listen(sb)}`;
  return {
    a,
    b: bUrl,
    seen,
    close: async () => {
      await Promise.all([sa, sb].map((s) => new Promise<void>((r) => s.close(() => r()))));
    },
  };
}

const g = globalThis as any;
const describeNative = typeof g.fetch === 'function' && typeof g.Request === 'function' ? describe : describe.skip;

describeNative('redirects with native Request and Response', () => {
  let env: Awaited<ReturnType<typeof servers>>;
  const nativeFetch = g.fetch;

  beforeEach(async () => {
    jest.restoreAllMocks();
    setOutboundHttpChecks(true);
    checks();
    env = await servers();
  });
  afterEach(async () => {
    _unpatchOutboundFetchForTests();
    await env.close();
  });

  it('307 replays the method, body and headers of a native Request', async () => {
    const request = new g.Request(`${env.a}/redirect/307/same`, {
      method: 'POST',
      body: 'payload',
      headers: { 'content-type': 'text/plain', 'x-trace': 't1' },
    });
    const response = await governed(() => guardFetch(nativeFetch)(request));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ method: 'POST', body: 'payload' });
    expect(env.seen.map((s) => [s.method, s.path, s.body])).toEqual([
      ['POST', '/redirect/307/same', 'payload'],
      ['POST', '/final', 'payload'],
    ]);
    expect(env.seen[1].headers['x-trace']).toBe('t1');
    expect(env.seen[1].headers['content-type']).toBe('text/plain');
  });

  it('308 replays a streamed body', async () => {
    const encoder = new TextEncoder();
    const stream = new g.ReadableStream({
      start(controller: any) {
        controller.enqueue(encoder.encode('chunk-1,'));
        controller.enqueue(encoder.encode('chunk-2'));
        controller.close();
      },
    });
    const response = await governed(() =>
      guardFetch(nativeFetch)(`${env.a}/redirect/308/same`, { method: 'PUT', body: stream, duplex: 'half' }),
    );
    expect(await response.json()).toEqual({ method: 'PUT', body: 'chunk-1,chunk-2' });
    expect(env.seen.map((s) => s.body)).toEqual(['chunk-1,chunk-2', 'chunk-1,chunk-2']);
  });

  it('302 after a POST continues as GET without a body or body headers', async () => {
    const request = new g.Request(`${env.a}/redirect/302/same`, {
      method: 'POST',
      body: 'payload',
      headers: { 'content-type': 'text/plain', 'x-trace': 't1' },
    });
    const response = await governed(() => guardFetch(nativeFetch)(request));
    expect(await response.json()).toEqual({ method: 'GET', body: '' });
    expect(env.seen[1].headers['content-type']).toBeUndefined();
    expect(env.seen[1].headers['x-trace']).toBe('t1');
  });

  it('drops credentials on a cross-origin redirect and keeps them on the same origin', async () => {
    const headers = { authorization: 'Bearer s', cookie: 'sid=1', 'x-ok': '1' };
    await governed(() => guardFetch(nativeFetch)(new g.Request(`${env.a}/redirect/307/same`, { headers })));
    expect(env.seen[1].headers.authorization).toBe('Bearer s');
    expect(env.seen[1].headers.cookie).toBe('sid=1');
    env.seen.length = 0;
    await governed(() => guardFetch(nativeFetch)(new g.Request(`${env.a}/redirect/307/other`, { headers })));
    expect(env.seen[1].headers.authorization).toBeUndefined();
    expect(env.seen[1].headers.cookie).toBeUndefined();
    expect(env.seen[1].headers['x-ok']).toBe('1');
  });

  it('reports the final url and redirected, like a native fetch', async () => {
    const native = await nativeFetch(`${env.a}/redirect/307/other`);
    const checked = await governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/307/other`));
    expect(checked.url).toBe(native.url);
    expect(checked.redirected).toBe(true);
    expect(native.redirected).toBe(true);
    expect(checked.headers.get('x-final')).toBe('yes');
    const direct = await governed(() => guardFetch(nativeFetch)(`${env.a}/final`));
    expect(direct.redirected).toBe(false);
  });

  it('checks each hop by its sanitized destination', async () => {
    jest.restoreAllMocks();
    const seen = checks();
    await governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/307/other?token=secret`));
    expect(seen.map(([, url]) => url)).toEqual([`${env.a}/redirect/307/other`, `${env.b}/final`]);
  });
});

describeNative('native header semantics and request_fingerprint', () => {
  let env: Awaited<ReturnType<typeof servers>>;
  const nativeFetch = g.fetch;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('crypto') as typeof import('crypto');
  const fingerprint = (method: string, url: string, body: string | null) =>
    crypto
      .createHmac('sha256', 'test-key')
      .update(`${method}\n${url}\n${body === null ? 'none' : crypto.createHash('sha256').update(body).digest('hex')}`)
      .digest('hex');
  const rawFingerprint = (method: string, url: string, bodyHash: string) =>
    crypto.createHmac('sha256', 'test-key').update(`${method}\n${url}\n${bodyHash}`).digest('hex');

  function inputs() {
    const seen: Record<string, string>[] = [];
    jest.spyOn(pep, 'checkPolicy').mockImplementation(async ({ context }) => {
      seen.push({ ...(context as { input: Record<string, string> }).input });
      return { effect: 'allow', would_have: false };
    });
    return seen;
  }

  beforeEach(async () => {
    jest.restoreAllMocks();
    setOutboundHttpChecks(true);
    env = await servers();
  });
  afterEach(async () => {
    _unpatchOutboundFetchForTests();
    await env.close();
  });

  it('init headers replace a Request headers on an allowed request, as native fetch does', async () => {
    inputs();
    const make = () => new g.Request(`${env.a}/final`, { headers: { 'x-drop': 'old', 'x-both': 'old' } });
    const init = { headers: { 'x-keep': 'new', 'x-both': 'new' } };
    await nativeFetch(make(), init);
    await governed(() => guardFetch(nativeFetch)(make(), init));
    const [native, checked] = env.seen.map((s) => s.headers);
    expect(native['x-drop']).toBeUndefined();
    expect(checked['x-drop']).toBeUndefined();
    expect([checked['x-keep'], checked['x-both']]).toEqual([native['x-keep'], native['x-both']]);
    expect([checked['x-keep'], checked['x-both']]).toEqual(['new', 'new']);
  });

  it('init headers replace a Request headers on every redirect hop too', async () => {
    inputs();
    const request = new g.Request(`${env.a}/redirect/307/same`, { headers: { 'x-drop': 'old' } });
    await governed(() => guardFetch(nativeFetch)(request, { headers: { 'x-keep': 'new' } }));
    expect(env.seen.map((s) => [s.headers['x-drop'], s.headers['x-keep']])).toEqual([
      [undefined, 'new'],
      [undefined, 'new'],
    ]);
  });

  it('sends a keyed fingerprint of method, full URL and body, and no query in clear', async () => {
    const seen = inputs();
    const url = `${env.a}/final?token=s3cr3t`;
    await governed(() => guardFetch(nativeFetch)(url, { method: 'POST', body: 'payload' }));
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).sort()).toEqual(['method', 'request_fingerprint', 'url']);
    expect(seen[0].request_fingerprint).toBe(fingerprint('POST', url, 'payload'));
    expect(JSON.stringify(seen)).not.toContain('s3cr3t');
    expect(JSON.stringify(seen)).not.toContain('token');
  });

  it('the same request gets the same fingerprint; a query, body or method change another', async () => {
    const seen = inputs();
    const send = (url: string, init: Record<string, unknown>) => governed(() => guardFetch(nativeFetch)(url, init));
    await send(`${env.a}/final?id=1`, { method: 'POST', body: 'x' });
    await send(`${env.a}/final?id=1#ignored-fragment`, { method: 'POST', body: 'x' });
    await send(`${env.a}/final?id=2`, { method: 'POST', body: 'x' });
    await send(`${env.a}/final?id=1`, { method: 'POST', body: 'y' });
    await send(`${env.a}/final?id=1`, { method: 'PUT', body: 'x' });
    const prints = seen.map((s) => s.request_fingerprint);
    expect(prints[0]).toBe(prints[1]);
    expect(new Set([prints[0], prints[2], prints[3], prints[4]]).size).toBe(4);
  });

  it('fingerprints every redirect hop by that hop', async () => {
    const seen = inputs();
    await governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/302/same`, { method: 'POST', body: 'payload' }));
    expect(seen.map((s) => s.request_fingerprint)).toEqual([
      fingerprint('POST', `${env.a}/redirect/302/same`, 'payload'),
      fingerprint('GET', `${env.a}/final`, null), // 302 after a POST: a GET without a body
    ]);
  });

  it('checks a streamed body before reading it: its first hop gets a one-time fingerprint, a resent copy a hashed one', async () => {
    const seen = inputs();
    const stream = new g.ReadableStream({
      start(controller: any) {
        controller.enqueue(new TextEncoder().encode('chunk'));
        controller.close();
      },
    });
    await governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/307/same`, { method: 'PUT', body: stream, duplex: 'half' }));
    const [first, replay] = seen.map((s) => s.request_fingerprint);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(rawFingerprint('PUT', `${env.a}/redirect/307/same`, 'unhashed'));
    // The 307 hop is resent from the bounded copy: known bytes, deterministic fingerprint.
    expect(replay).toBe(fingerprint('PUT', `${env.a}/final`, 'chunk'));
    expect(env.seen.map((s) => s.body)).toEqual(['chunk', 'chunk']);
  });

  it('two stream-body calls to the same URL never share a fingerprint; buffered bodies do', async () => {
    const seen = inputs();
    const url = `${env.a}/final?id=1`;
    const stream = () =>
      new g.ReadableStream({
        start(controller: any) {
          controller.enqueue(new TextEncoder().encode('same'));
          controller.close();
        },
      });
    const send = (init: Record<string, unknown>) => governed(() => guardFetch(nativeFetch)(url, init));
    await send({ method: 'POST', body: stream(), duplex: 'half' });
    await send({ method: 'POST', body: stream(), duplex: 'half' });
    await send({ method: 'POST', body: new g.Request(url, { method: 'POST', body: 'same' }).body, duplex: 'half' });
    await send({ method: 'POST', body: 'same' });
    await send({ method: 'POST', body: new TextEncoder().encode('same') });
    await send({ method: 'POST', body: new g.Blob(['same']) });
    await send({ method: 'POST', body: 'same', redirect: 'manual' });
    await send({ method: 'POST', body: new g.Blob(['same']), redirect: 'manual' });
    const prints = seen.map((s) => s.request_fingerprint);
    expect(new Set(prints.slice(0, 3)).size).toBe(3);
    expect(prints.slice(0, 3)).not.toContain(prints[3]);
    expect(new Set(prints.slice(3))).toEqual(new Set([fingerprint('POST', url, 'same')]));
  });

  it('with redirect manual, checks a Request body without reading or consuming it, never with a reusable fingerprint', async () => {
    const seen = inputs();
    const request = new g.Request(`${env.a}/final`, { method: 'POST', body: 'payload', redirect: 'manual' });
    const again = request.clone();
    await governed(() => guardFetch(nativeFetch)(request));
    await governed(() => guardFetch(nativeFetch)(again));
    // Not read, so not bound: every check gets a fresh fingerprint, never a reusable one.
    expect(seen[0].request_fingerprint).not.toBe(rawFingerprint('POST', `${env.a}/final`, 'unhashed'));
    expect(seen[0].request_fingerprint).not.toBe(seen[1].request_fingerprint);
    expect(env.seen.map((s) => s.body)).toEqual(['payload', 'payload']);
  });

  it('denies before reading a stream body, even from a producer that never sends', async () => {
    jest.spyOn(pep, 'checkPolicy').mockRejectedValue(new AgentBlockedError('denied by Environment Boundary'));
    let pulls = 0;
    const stalled = new g.ReadableStream({ pull: () => { pulls += 1; return new Promise(() => undefined); } }, { highWaterMark: 0 });
    const outcome = governed(() => guardFetch(nativeFetch)(`${env.a}/final`, { method: 'PUT', body: stalled, duplex: 'half' }));
    const timeout = new Promise((resolve) => setTimeout(() => resolve('still reading the body'), 1000).unref());
    expect(await Promise.race([outcome.catch((e: unknown) => e), timeout])).toBeInstanceOf(AgentBlockedError);
    expect(pulls).toBe(0);
    expect(env.seen).toEqual([]);
  });

  it('keeps at most 1 MiB of a streamed body and fails closed on a redirect that needs more', async () => {
    const seen = inputs();
    const big = new Uint8Array(REPLAY_LIMIT_BYTES / 2 + 1).fill(97);
    const stream = new g.ReadableStream({
      start(controller: any) {
        controller.enqueue(big);
        controller.enqueue(big);
        controller.close();
      },
    });
    const outcome = governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/307/other`, { method: 'PUT', body: stream, duplex: 'half' }));
    await expect(outcome).rejects.toThrow(/cannot be resent on a 307 redirect/);
    // The first hop got the whole body; the redirect target is neither checked nor sent.
    expect(env.seen.map((s) => [s.path, s.body.length])).toEqual([['/redirect/307/other', big.length * 2]]);
    expect(seen).toHaveLength(1);
  });

  it('aborting stops a streamed upload and cancels its source', async () => {
    inputs();
    let cancelled = false;
    const source = new g.ReadableStream(
      {
        start(controller: any) {
          controller.enqueue(new TextEncoder().encode('first,'));
        },
        cancel: () => {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const controller = new AbortController();
    const outcome = governed(() =>
      guardFetch(nativeFetch)(`${env.a}/final`, { method: 'PUT', body: source, duplex: 'half', signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 100);
    await expect(outcome).rejects.toMatchObject({ name: 'AbortError' });
    for (let waited = 0; !cancelled && waited < 2000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cancelled).toBe(true);
  });

  it('sends the first request and every redirect through the caller dispatcher', async () => {
    inputs();
    await nativeFetch(`${env.a}/final`); // the global dispatcher exists after a first fetch
    // Jest runs tests in another global than fetch's: reach fetch's own through its Function.
    const fetchRealm = (nativeFetch.constructor as FunctionConstructor)('return globalThis')();
    const globalDispatcher = fetchRealm[Symbol.for('undici.globalDispatcher.1')];
    // Node 18 under jest does not expose it to the test; the fake-fetch dispatcher test covers it there.
    if (!globalDispatcher) return;
    const dispatched: string[] = [];
    const dispatcher = Object.create(globalDispatcher, {
      dispatch: {
        value: (opts: { origin: unknown; path: string }, handler: unknown) => {
          dispatched.push(`${String(opts.origin)}${opts.path}`);
          return globalDispatcher.dispatch(opts, handler);
        },
      },
    });
    env.seen.length = 0;
    await governed(() => guardFetch(nativeFetch)(`${env.a}/redirect/307/other`, { dispatcher }));
    expect(dispatched).toEqual([`${env.a}/redirect/307/other`, `${env.b}/final`]);
  });
});

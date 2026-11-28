import * as http from 'http';
import { AgentBlockedError, ApprovalPending } from '../governance/policy';
import { runIdentity } from '../config/runtime-config';
import * as pep from '../governance/pep';
import {
  _unpatchOutboundFetchForTests,
  guardFetch,
  outboundHttpEnabled,
  patchOutboundFetch,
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

  it('never checks Traccia itself', async () => {
    await governed(async () => {
      expect(shouldCheckOutbound('https://app.traccia.ai/api/v1/policy/check')).toBe(false);
    });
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

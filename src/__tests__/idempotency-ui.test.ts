/** The dashboard's idempotency settings, applied per tool call (names mirror the Python SDK's tests). */

import { AxiosInstance } from 'axios';
import { govern, GovernOptions } from '../governance/govern';
import * as policy from '../governance/policy';
import { _resetUiSettingsForTests } from '../governance/idempotency-ui';
import { deriveKey, idempotencyKey } from '../governance/idempotency';
import { _resetPepStateForTests, _setPepHttpClientForTests, checkPolicy } from '../governance/pep';
import * as spanContext from '../context/context';
import type { IdempotencyOptions } from '../index';

jest.mock('../config/config', () => ({
  loadConfig: jest.fn(() => ({
    tracing: {
      api_key: 'test-key',
      endpoint: 'https://app.traccia.ai/v1/traces',
    },
  })),
  findConfigFile: jest.fn(),
}));

const TOKEN = 'tok';

/**
 * Records checks and settles; an idempotent check gets a reservation, so it settles. Like the
 * dashboard, a check of a tool `coldTools` lists, sent unmarked by an SDK with the
 * idempotency_tools capability, is answered with that tool's settings.
 */
class PolicyServer {
  checks: Array<Record<string, any>> = [];
  settles: Array<Record<string, any>> = [];
  checkCaps: Array<string | undefined> = [];
  coldTools: Record<string, unknown> = {};
  /** A broken server: every check of a cold tool gets settings, whatever it asked. */
  alwaysSettings = false;

  client(): AxiosInstance {
    return {
      post: async (url: string, body: Record<string, any>, config?: { headers?: Record<string, string> }) => {
        if (url.endsWith('/check')) {
          this.checks.push(body);
          const caps = config?.headers?.['X-Traccia-Caps'];
          this.checkCaps.push(caps);
          const name = body.action.name as string;
          const asked = caps === 'idempotency_tools' && !body.action.idempotent;
          if (name in this.coldTools && (asked || this.alwaysSettings)) {
            return { status: 200, data: { id: 's', effect: 'deny', would_have: false, reasons: ['idempotency_settings'],
              obligations: { idempotency_denied: 'idempotency_settings', idempotency_settings: { [name]: this.coldTools[name] } } } };
          }
          const obligations: Record<string, unknown> = {};
          const idem = body.context?.idempotency || {};
          if (idem.key) obligations.idempotency = { key: idem.key, token: TOKEN, window_s: 3600 };
          return { status: 200, data: { id: 'dec', effect: 'allow', would_have: false, reasons: [], obligations } };
        }
        this.settles.push(body);
        return { status: 200, data: { ok: true } };
      },
    } as unknown as AxiosInstance;
  }

  /** Each check's context.idempotency (undefined for a check that is not idempotent). */
  idempotency(): Array<Record<string, any> | undefined> {
    return this.checks.map((c) => c.context.idempotency);
  }

  sources(): Array<string | undefined> {
    return this.idempotency().map((i) => i?.source);
  }

  outcomes(): string[] {
    return this.settles.map((s) => s.idempotency.outcome);
  }
}

describe('dashboard idempotency settings', () => {
  let server: PolicyServer;
  let warn: jest.SpyInstance;
  let statusGets: Array<{ url: string; headers: Record<string, string> }>;
  /** idempotency_tools per agent in the status answer; an agent not here gets none. */
  let toolsByAgent: Record<string, unknown>;
  let statusCode: number;
  let savedAgent: string | undefined;

  beforeEach(() => {
    jest.spyOn(spanContext, 'getCurrentSpan').mockRestore();
    policy._resetPolicyStateForTests();
    _resetPepStateForTests();
    _resetUiSettingsForTests();
    server = new PolicyServer();
    _setPepHttpClientForTests(server.client());
    statusGets = [];
    toolsByAgent = {};
    statusCode = 200;
    policy._setHttpClientForTests({
      get: async (url: string, config: { headers: Record<string, string> }) => {
        statusGets.push({ url, headers: config.headers });
        const agent = /agents\/([^/]+)\/status/.exec(url)![1];
        const data: Record<string, unknown> = { status: 'allowed' };
        if (agent in toolsByAgent) data.idempotency_tools = toolsByAgent[agent];
        return { status: statusCode, data };
      },
      post: async () => ({ status: 200, data: {} }),
    } as unknown as AxiosInstance);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    savedAgent = process.env.TRACCIA_AGENT_ID;
    process.env.TRACCIA_AGENT_ID = 'a1'; // the agent a tool called outside any run runs as
  });
  afterEach(() => {
    warn.mockRestore();
    policy._resetPolicyStateForTests();
    if (savedAgent === undefined) delete process.env.TRACCIA_AGENT_ID;
    else process.env.TRACCIA_AGENT_ID = savedAgent;
  });

  /** The console warnings that contain every one of `parts`. */
  const warnings = (...parts: string[]) =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => parts.every((p) => m.includes(p)));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = <F extends (...args: any[]) => any>(name: string, fn: F, opts: Partial<GovernOptions> = {}) =>
    govern({ name, asType: 'tool', ...opts })(fn) as (...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>;


  test.each(['refund', ' Refund '])('ui settings mark an unmarked tool idempotent (listed as %j)', async (listed) => {
    toolsByAgent.a1 = { [listed]: {} };
    const refund = tool('refund', async (_args: { order_id: string }) => {
      await Promise.resolve();
      return idempotencyKey();
    });
    expect(await refund({ order_id: 'o1' })).toMatch(/^idk1_/);
    expect(server.checks[0].action).toEqual({ type: 'tool_call', name: 'refund', idempotent: true });
    expect(server.checks[0].context.idempotency).toMatchObject({ key: deriveKey('a1', 'refund', { order_id: 'o1' }), source: 'ui' });
    expect(server.outcomes()).toEqual(['commit']);
  });

  it('ui settings from the last answer still apply when the status check goes unanswered', async () => {
    toolsByAgent.a1 = { refund: {} };
    const refund = tool('refund', (args: { order_id: string }) => args.order_id);
    const run = (orderId: string) =>
      govern({ policyFailMode: 'open' })(async () => {
        await refund({ order_id: orderId });
      })().catch(() => undefined);
    await run('o1');
    const later = Date.now() + 120_000; // the cached answer has expired
    const now = jest.spyOn(Date, 'now').mockReturnValue(later);
    statusCode = 503;
    try {
      await run('o2');
    } finally {
      now.mockRestore();
    }
    expect(statusGets).toHaveLength(2);
    expect(server.checks.map((c) => c.action.idempotent)).toEqual([true, true]);
  });

  describe('cold start: the check answers a listed tool sent unmarked with its settings', () => {
    const run = <T,>(body: () => Promise<T>) => govern({ policyFailMode: 'open' })(body)();
    beforeEach(() => {
      statusCode = 503; // no settings from the status
    });

    it('keys the call with the settings the check sends, as a warm process does', async () => {
      server.coldTools = { refund: { key_fields: ['order_id'] } };
      const refund = tool('refund', (_args: { order_id: string; amount: number }) => idempotencyKey());
      const key = await run(() => refund({ order_id: 'o1', amount: 5 }));
      const [first, second] = server.checks;
      expect(first.action.idempotent).toBeUndefined();
      expect(server.checkCaps).toEqual(['idempotency_tools', undefined]);
      expect(second.action.idempotent).toBe(true);
      expect(second.context.idempotency).toMatchObject({ key: deriveKey('a1', 'refund', { order_id: 'o1', amount: 5 }, ['order_id']), source: 'ui' });
      expect(second.context.idempotency.recheck).toBeUndefined();
      expect(key).toMatch(/^idk1_/);
      expect(server.outcomes()).toEqual(['commit']);
    });

    it('keeps the settings for the rest of the run', async () => {
      server.coldTools = { refund: {} };
      const refund = tool('refund', (args: { order_id: string }) => args.order_id);
      await run(async () => {
        await refund({ order_id: 'o1' });
        await refund({ order_id: 'o2' });
      });
      expect(server.checks.map((c) => Boolean(c.action.idempotent))).toEqual([false, true, true]);
    });

    it('checks a call the settings cannot key as unkeyable', async () => {
      server.coldTools = { refund: { key_fields: ['order_ref'] } };
      const refund = tool('refund', (args: { order_id: string }) => args.order_id);
      await run(() => refund({ order_id: 'o1' }));
      expect(server.idempotency()[1]?.unkeyable).toContain('order_ref');
    });

    it('leaves only the real decision on the span', async () => {
      server.coldTools = { refund: {} };
      const refund = tool('refund', (_args: { order_id: string }) => ({ ...spanContext.getCurrentSpan()!.attributes }));
      const attrs = (await run(() => refund({ order_id: 'o1' }))) as Record<string, unknown>;
      expect(attrs['traccia.policy.decision_id']).toBe('dec');
      expect(attrs['traccia.policy.effect']).toBe('allow');
      expect(attrs['traccia.policy.reason']).toBeUndefined(); // not the settings answer's reason
    });

    it('asks for settings once', async () => {
      server.coldTools = { refund: {} };
      server.alwaysSettings = true;
      const ran: string[] = [];
      const refund = tool('refund', (args: { order_id: string }) => {
        ran.push(args.order_id);
      });
      const error = await run(() => refund({ order_id: 'o1' })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(policy.AgentBlockedError);
      expect(error).not.toBeInstanceOf(policy.ToolSettingsReply);
      expect(server.checks).toHaveLength(2);
      expect(ran).toEqual([]);
    });

    it('never asks for settings from a raw policy check', async () => {
      server.coldTools = { refund: {} };
      await checkPolicy({ action: { type: 'tool_call', name: 'refund' } }).catch(() => undefined);
      expect(server.checkCaps).toEqual([undefined]);
    });
  });

  it('argNames key a dashboard-picked tool that takes positional arguments by name', async () => {
    toolsByAgent.a1 = { transfer: {} };
    const transfer = tool('transfer', (_account: string, _amount: number) => idempotencyKey(), { argNames: ['account', 'amount'] });
    await transfer('A', 10);
    expect(server.idempotency()[0]).toMatchObject({ key: deriveKey('a1', 'transfer', { account: 'A', amount: 10 }), source: 'ui' });
  });

  it('ui settings override the code ones; code-only options are kept', async () => {
    toolsByAgent.a1 = { refund: { key_fields: ['order_id'], scope: 'workspace' } };
    const options: IdempotencyOptions = { idempotent: true, keyFields: ['amount'], keyExtra: () => ({ tenant: 't1' }) };
    const refund = tool('refund', (_args: { order_id: string; amount: number }) => 'ok', options);
    await refund({ order_id: 'o1', amount: 5 });
    expect(server.checks[0].action.idempotency_scope).toBe('workspace');
    expect(server.idempotency()[0]).toMatchObject({
      key: deriveKey(undefined, 'refund', { order_id: 'o1', amount: 5 }, ['order_id'], { tenant: 't1' }),
      source: 'ui',
    });
  });

  // Settings the tool cannot take, or a key field the call lacks, make the call unkeyable; it still runs.
  test.each([
    ['a key field that is not a name', { key_fields: [1] }, 'dashboard idempotency settings: '],
    ['a key field missing from the call', { key_fields: ['orderid'] }, "dashboard idempotency settings: key field 'orderid'"],
  ])('ui settings with %s make the tool unkeyable, logged once', async (_label, settings, reason) => {
    toolsByAgent.a1 = { refund: settings };
    const ran: string[] = [];
    const refund = tool('refund', (args: { order_id: string }) => {
      ran.push(args.order_id);
      expect(() => idempotencyKey()).toThrow(reason);
      return 'ran';
    });
    await refund({ order_id: 'o1' });
    await refund({ order_id: 'o2' });
    expect(ran).toEqual(['o1', 'o2']);
    expect(server.idempotency()).toEqual(Array(2).fill({ unkeyable: expect.stringContaining(reason), source: 'ui' }));
    expect(server.settles).toEqual([]);
    expect(warnings("'refund'", 'cannot be keyed')).toHaveLength(1);
  });

  it('no settings when the status check is unanswered: code specs only', async () => {
    statusCode = 503;
    toolsByAgent.a1 = { refund: {} };
    const charge = tool('charge', (_args: { order_id: string }) => 'ok', { idempotent: true });
    const refund = tool('refund', (_args: { order_id: string }) => 'ok');
    await govern({ policyFailMode: 'open' })(async () => {
      await charge({ order_id: 'o1' });
      await refund({ order_id: 'o1' });
    })();
    expect(server.idempotency()).toEqual([expect.objectContaining({ source: 'code' }), undefined]);
  });

  it('ui settings belong to the run agent', async () => {
    toolsByAgent.a1 = { refund: {} };
    toolsByAgent.a2 = {};
    const refund = tool('refund', (_args: { order_id: string }) => 'ok');
    const inner = govern({ agentId: 'a2' })(async () => refund({ order_id: 'o2' }));
    await govern({ agentId: 'a1' })(async () => {
      await refund({ order_id: 'o1' });
      await inner();
      await refund({ order_id: 'o3' });
    })();
    expect(server.sources()).toEqual(['ui', undefined, 'ui']);
  });

  it('the tool span and check say where idempotency came from, and in_code when marked in code', async () => {
    toolsByAgent.a1 = { refund: {}, both: {} };
    const attrs = () => ({ ...(spanContext.getCurrentSpan()!.attributes as Record<string, unknown>) });
    const seen = await govern({ agentId: 'a1' })(async () => [
      await tool('refund', (_args: { id: string }) => attrs())({ id: 'x' }),
      await tool('charge', (_args: { id: string }) => attrs(), { idempotent: true })({ id: 'x' }),
      await tool('both', (_args: { id: string }) => attrs(), { idempotent: true })({ id: 'x' }),
      await tool('search', (_args: { id: string }) => attrs())({ id: 'x' }),
    ])();
    expect(
      seen.map((a: Record<string, unknown>) => [a['tool.idempotent'], a['tool.idempotency_source'], a['tool.idempotent_in_code']]),
    ).toEqual([
      [true, 'ui', undefined],
      [true, 'code', true],
      [true, 'ui', true],
      [undefined, undefined, undefined],
    ]);
    expect(server.idempotency().map((i) => i?.in_code)).toEqual([undefined, true, true, undefined]);
  });

  // The Python SDK's key for the same call and settings, computed once and pinned.
  const PY_UI_KEY = 'idk1_75d77441477f5f3a0372c37c090be4b3ac21579a7f2a21b8b8d50e429132794c';
  const PY_UI_WORKSPACE_KEY = 'idk1_a754e9ca9785430331513eb4a4e202befe3345b532f2df36c6b5d036fd6c77e0';
  test.each([
    ['agent', {}, PY_UI_KEY],
    ['workspace', { scope: 'workspace' }, PY_UI_WORKSPACE_KEY],
  ])('parity: python and node derive the same key for the same UI settings (%s scope)', async (_label, extra, expected) => {
    toolsByAgent['agent-ui'] = { refund: { key_fields: ['order_id', 'amount'], key_types: { amount: 'number' }, ...extra } };
    const refund = tool('refund', (_args: { order_id: string; amount: string; note: string }) => 'ok');
    await govern({ agentId: 'agent-ui' })(async () => refund({ order_id: 'o-77', amount: '10.50', note: 'late' }))();
    expect(server.idempotency()[0]).toMatchObject({ key: expected, source: 'ui' });
  });
});

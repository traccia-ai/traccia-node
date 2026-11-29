import axios from 'axios';
import { shouldSkipHttp } from '../instrumentation/http-skip';
import { AgentBlockedError, ApprovalPending, GovernanceConfigError, pendingToolResult } from '../governance/policy';
import {
  checkPolicy,
  enforceLlmCall,
  enforceToolCall,
  noteRetrievalAttributes,
  rememberToolResult,
  reservedUsd,
  estimateTokens,
  IMAGE_PROMPT_CHARS,
  trackPendingSettle,
  flushPendingSettles,
  settlePolicy,
  _asOtelHexForTests,
  _setPepHttpClientForTests,
  _resetPepStateForTests,
} from '../governance/pep';
import { runIdentity } from '../config/runtime-config';
import { clearClientConfig, setClientConfig } from '../config/client-config';
import * as spanContext from '../context/context';

jest.mock('../config/config', () => ({
  loadConfig: jest.fn(() => ({
    tracing: {
      api_key: 'test-key',
      endpoint: 'https://app.traccia.ai/v1/traces',
    },
  })),
  findConfigFile: jest.fn(),
}));

describe('governance pep', () => {
  beforeEach(() => {
    _resetPepStateForTests();
    jest.clearAllMocks();
  });

  it('skips policy check and settle URLs', () => {
    expect(shouldSkipHttp('https://app.traccia.ai/api/v1/policy/check')).toBe(true);
    expect(shouldSkipHttp('http://localhost:8001/api/v1/policy/settle')).toBe(true);
  });

  it('does not check when pep is off', async () => {
    const kwargs = { model: 'gpt-4o' };
    await expect(enforceLlmCall(kwargs)).resolves.toBeUndefined();
    expect(kwargs.model).toBe('gpt-4o');
  });

  it('raises a readable AgentBlockedError on deny', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-1',
        effect: 'deny',
        would_have: false,
        reasons: ['spend exceeded cap'],
        remaining_budget_usd: 0.0,
        obligations: {},
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await expect(checkPolicy({ action: { type: 'llm_call', model: 'gpt-4o' } })).rejects.toEqual(
        expect.objectContaining({
          name: 'AgentBlockedError',
          decisionId: 'dec-1',
          remainingBudgetUsd: 0,
          message: expect.stringContaining('spend exceeded cap'),
        }),
      );
    });
    expect(post).toHaveBeenCalled();
  });

  it('swaps the model on reshape', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-2',
        effect: 'reshape',
        would_have: false,
        reasons: ['use cheaper model'],
        obligations: { cheaper_model: 'gpt-4o-mini' },
        remaining_budget_usd: 1.0,
      },
    });
    _setPepHttpClientForTests(client);

    const kwargs = { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] };
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const out = await enforceLlmCall(kwargs);
      expect(out?.effect).toBe('reshape');
      expect(kwargs.model).toBe('gpt-4o-mini');
    });
  });

  it.each([
    ['responses', { max_output_tokens: 100 }, 'openai', 'responses', 100, { max_output_tokens: 5 }],
    ['chat max_completion_tokens', { max_completion_tokens: 100 }, 'openai', undefined, 100, { max_completion_tokens: 5 }],
    ['chat max_tokens', { max_tokens: 100 }, 'openai', undefined, 100, { max_tokens: 5 }],
    ['openai chat without a cap', {}, 'openai', undefined, undefined, { max_completion_tokens: 5 }],
    ['anthropic', { max_tokens: 100 }, 'anthropic', undefined, 100, { max_tokens: 5 }],
    ['groq max_completion_tokens', { max_completion_tokens: 100 }, 'groq', undefined, 100, { max_completion_tokens: 5 }],
    ['groq max_tokens', { max_tokens: 100 }, 'groq', undefined, 100, { max_tokens: 5 }],
    ['groq without a cap', {}, 'groq', undefined, undefined, { max_tokens: 5 }],
    [
      'gemini',
      { generation_config: { max_output_tokens: 100, temperature: 0.2 } },
      'google_gemini',
      undefined,
      100,
      { generation_config: { max_output_tokens: 5, temperature: 0.2 } },
    ],
  ])('clamps the %s token cap', async (_name, cap, vendor, api, sentCap, clamped) => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-c', effect: 'reshape', would_have: false, obligations: { clamp_max_tokens: 5 } },
    });
    _setPepHttpClientForTests(client);

    const kwargs: Record<string, unknown> = { model: 'm', ...cap };
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceLlmCall(kwargs, vendor, api);
    });
    expect((post.mock.calls[0][1] as { context: { max_tokens?: number } }).context.max_tokens).toBe(sentCap);
    expect(kwargs).toEqual({ model: 'm', ...clamped });
  });

  it('sends the vendor so Spend Cap prices the right provider', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-v', effect: 'allow', would_have: false, obligations: {} },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceLlmCall({ model: 'gemini-2.0-flash-001' }, 'google_gemini');
    });
    const body = post.mock.calls[0][1] as { context: Record<string, unknown> };
    expect(body.context.vendor).toBe('google_gemini');
  });

  it('proceeds when would_have is true', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-3',
        effect: 'deny',
        would_have: true,
        reasons: ['would deny'],
        obligations: {},
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const out = await checkPolicy({ action: { type: 'llm_call' } });
      expect(out.would_have).toBe(true);
    });
  });

  it('sends a tool_call action for tools', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-4', effect: 'allow', would_have: false, reasons: [] },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const out = await enforceToolCall('search', { q: 'x' });
      expect(out?.effect).toBe('allow');
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      action: { type: 'tool_call', name: 'search' },
      context: { input: { q: 'x' }, tool_name: 'search' },
    });
  });

  it('raises AgentBlockedError on a refund amount deny', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-refund',
        effect: 'deny',
        would_have: false,
        reasons: ['Refund Guard amount $80.000 is above $50.000'],
        obligations: {},
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await expect(enforceToolCall('issue_refund', { amount: 80 })).rejects.toEqual(
        expect.objectContaining({
          name: 'AgentBlockedError',
          decisionId: 'dec-refund',
          message: expect.stringContaining('above'),
        }),
      );
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      action: { type: 'tool_call', name: 'issue_refund' },
      context: { input: { amount: 80 }, tool_name: 'issue_refund' },
    });
  });

  it('raises ApprovalPending on a held refund and not AgentBlockedError', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-queue',
        effect: 'queue',
        would_have: false,
        approval_id: 'appr-1',
        approval_expires_at: '2026-10-06T00:15:00+00:00',
        reasons: ['needs approval'],
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      try {
        await enforceToolCall('issue_refund', { amount: 40 });
        throw new Error('expected ApprovalPending');
      } catch (err) {
        expect(err).toBeInstanceOf(ApprovalPending);
        expect(err).not.toBeInstanceOf(AgentBlockedError);
        expect(pendingToolResult(err as ApprovalPending)).toEqual({
          status: 'pending_approval',
          approval_id: 'appr-1',
          expires_at: '2026-10-06T00:15:00+00:00',
        });
      }
    });
  });

  it('returns a would-have queue without throwing', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-wh', effect: 'queue', would_have: true, reasons: ['needs approval'] },
    });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const out = await enforceToolCall('issue_refund', { amount: 40 });
      expect(out?.would_have).toBe(true);
    });
  });

  it('raises AgentBlockedError on a high-risk tool name deny', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-risk',
        effect: 'deny',
        would_have: false,
        reasons: ['High-Risk Tool delete_account is not allowed unsupervised'],
        obligations: {},
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await expect(enforceToolCall('delete_account', {})).rejects.toEqual(
        expect.objectContaining({
          name: 'AgentBlockedError',
          message: expect.stringContaining('delete_account'),
        }),
      );
    });
  });

  it('raises AgentBlockedError on a dangerous shell pattern deny', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: {
        id: 'dec-shell',
        effect: 'deny',
        would_have: false,
        reasons: ['Dangerous Shell Commands matched rm -rf'],
        obligations: {},
      },
    });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await expect(enforceToolCall('shell', { command: 'rm -rf /' })).rejects.toEqual(
        expect.objectContaining({
          name: 'AgentBlockedError',
          message: expect.stringContaining('rm -rf'),
        }),
      );
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      action: { type: 'tool_call', name: 'shell' },
      context: { input: { command: 'rm -rf /' }, tool_name: 'shell' },
    });
  });

  it('blocks by default when the check fails (TRC-342)', async () => {
    const client = axios.create();
    jest.spyOn(client, 'post').mockRejectedValue(new Error('timeout'));
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const err = await checkPolicy({ action: { type: 'llm_call' } }).catch((e) => e);
      expect(err).toBeInstanceOf(AgentBlockedError);
      expect(err.reasons).toEqual(['check_error']);
    });
  });

  it('maps HTTP error responses to check_http_error', async () => {
    const client = axios.create();
    const err = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { status: 503 },
    });
    jest.spyOn(client, 'post').mockRejectedValue(err);
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      const err = await checkPolicy({ action: { type: 'llm_call' } }).catch((e) => e);
      expect(err.reasons).toEqual(['check_http_error']);
    });
  });

  it('formats integer trace ids as padded hex', () => {
    expect(_asOtelHexForTests(1, 32)).toBe(`${'0'.repeat(31)}1`);
    expect(_asOtelHexForTests('abc', 32)).toBe('abc');
    expect(_asOtelHexForTests(null, 32)).toBeUndefined();
  });

  it('includes trace_id on settle, matching Python', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({ status: 200, data: {} });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await settlePolicy(
        { obligations: { reserved_usd: 0.25 } },
        { actualUsd: 0.1 },
      );
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      agent_id: 'support',
      reserved_usd: 0.25,
      actual_usd: 0.1,
    });
    expect(post.mock.calls[0][1]).toHaveProperty('trace_id');
  });

  it.each([
    ['success', { actualUsd: 0.1 }],
    ['estimate', { model: 'm', vendor: 'groq', inputTokens: 3, outputTokens: 0 }],
    ['release (failure, abort or cancellation)', { release: true }],
  ])('sends the check reservation_id on a %s settle, with reserved_usd for older servers', async (_name, opts) => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({ status: 200, data: {} });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, () =>
      settlePolicy({ obligations: { reserved_usd: 0.25, reservation_id: 'rid-signed-token' } }, opts),
    );
    expect(post.mock.calls[0][1]).toMatchObject({ reservation_id: 'rid-signed-token', reserved_usd: 0.25 });
  });

  it('settles a check from an older server without a reservation_id', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({ status: 200, data: {} });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, () =>
      settlePolicy({ obligations: { reserved_usd: 0.25 } }, { actualUsd: 0.1 }),
    );
    expect(post.mock.calls[0][1]).not.toHaveProperty('reservation_id');
  });

  it('settles a decision with the credentials and agent its check used', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-r', effect: 'allow', would_have: false, obligations: { reserved_usd: 0.25 } },
    });
    _setPepHttpClientForTests(client);
    setClientConfig('init-key', 'http://127.0.0.1:9/v1/traces');
    try {
      const decision = await runIdentity({ agentId: 'support', pepEnabled: true }, () =>
        checkPolicy({ action: { type: 'llm_call', model: 'gpt-4o' } }),
      );
      // stopTracing() cleared the init() credentials; another agent is current.
      clearClientConfig();
      await runIdentity({ agentId: 'other' }, () => settlePolicy(decision, { actualUsd: 0.1 }));
    } finally {
      clearClientConfig();
    }
    expect(post).toHaveBeenCalledTimes(2);
    const [url, body, options] = post.mock.calls[1] as [string, Record<string, unknown>, { headers: Record<string, string> }];
    expect(url).toBe('http://127.0.0.1:9/api/v1/policy/settle');
    expect(body).toMatchObject({ agent_id: 'support', reserved_usd: 0.25, actual_usd: 0.1 });
    expect(options.headers.Authorization).toBe('Bearer init-key');
  });

  it('still settles a decision it did not check with the current credentials', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({ status: 200, data: {} });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support' }, () => settlePolicy({ obligations: { reserved_usd: 0.25 } }));
    expect(post.mock.calls[0][0]).toBe('https://app.traccia.ai/api/v1/policy/settle');
    expect((post.mock.calls[0][2] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer test-key');
  });

  it('sends model, vendor and token counts on settle for the server to price', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({ status: 200, data: {} });
    _setPepHttpClientForTests(client);

    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await settlePolicy(
        { obligations: { reserved_usd: 0.25 } },
        { model: 'llama-3.3-70b-versatile', vendor: 'groq', inputTokens: 11, outputTokens: 5 },
      );
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      reserved_usd: 0.25,
      release: false,
      model: 'llama-3.3-70b-versatile',
      vendor: 'groq',
      input_tokens: 11,
      output_tokens: 5,
    });
    expect(post.mock.calls[0][1]).toHaveProperty('actual_usd', undefined);
  });

  describe('estimateTokens', () => {
    it('counts string content as before', () => {
      // 'Be brief.' + newline + 'Capital of France?' is 28 characters.
      expect(
        estimateTokens({
          messages: [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'Capital of France?' },
          ],
        })
      ).toBe(7);
      expect(estimateTokens({ prompt: 'x'.repeat(40) })).toBe(10);
      expect(estimateTokens({ messages: [{ role: 'user', content: null }] })).toBeUndefined();
    });

    it('counts the text of content parts, not "[object Object]"', () => {
      const text = 'x'.repeat(40000);
      expect(estimateTokens({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] })).toBe(10000);
    });

    it('counts each image part at a fixed allowance, whatever its URL size', () => {
      const content = [
        { type: 'text', text: 'What is in these images?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(500000) } },
        { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
      ];
      expect(estimateTokens({ messages: [{ role: 'user', content }] })).toBe(
        Math.floor((24 + 2 * IMAGE_PROMPT_CHARS) / 4)
      );
    });

    it('counts tool call arguments sent back in the conversation', () => {
      const args = 'y'.repeat(400);
      expect(
        estimateTokens({
          messages: [{ role: 'assistant', content: null, tool_calls: [{ function: { name: 'f', arguments: args } }] }],
        })
      ).toBe(100);
    });
  });

  it('flushPendingSettles waits for background settles, and returns at once with none', async () => {
    await expect(flushPendingSettles()).resolves.toBeUndefined();
    let finish: () => void = () => undefined;
    trackPendingSettle(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    let flushed = false;
    const flushing = flushPendingSettles().then(() => {
      flushed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(flushed).toBe(false);
    finish();
    await flushing;
    expect(flushed).toBe(true);
  });

  it('reports the reserved amount of a decision', () => {
    expect(reservedUsd({ obligations: { reserved_usd: 0.25 } })).toBe(0.25);
    expect(reservedUsd({ obligations: {} })).toBeUndefined();
    expect(reservedUsd(undefined)).toBeUndefined();
  });

  it('sends the last read timestamp and customer id on a write check', async () => {
    jest.spyOn(spanContext, 'getCurrentSpan').mockReturnValue({
      context: { traceId: 'run-1', spanId: 'span-1', traceFlags: 1 },
      attributes: {},
      setAttribute: jest.fn(),
    } as never);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      rememberToolResult('search', { q: 'x' });
      rememberToolResult('get_refund_policy', { as_of: '2026-09-24T11:40:00Z', text: 'policy' });
    });
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-fresh', effect: 'allow', would_have: false, reasons: [] },
    });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceToolCall('issue_refund', { amount: 10, customer: { id: 'alice' } });
    });
    const body = post.mock.calls[0][1] as { context: { freshness: unknown[]; customer_id: string } };
    expect(body.context.freshness).toEqual(
      expect.arrayContaining([
        { tool: 'get_refund_policy', read_at: '2026-09-24T11:40:00Z', field: 'as_of' },
      ]),
    );
    expect(body.context.customer_id).toBe('alice');
  });

  it('sends prompt pin fields and a real retrieval count on the LLM check', async () => {
    noteRetrievalAttributes('abc', { 'traccia.retrieval.chunk_count': 4 });
    jest.spyOn(spanContext, 'getCurrentSpan').mockReturnValue({
      context: { traceId: 'abc', spanId: 'def', traceFlags: 1 },
      attributes: {
        'traccia.prompt.name': 'refund-policy',
        'traccia.prompt.label': 'production',
        'traccia.prompt.version_id': 'ver-1',
      },
      setAttribute: jest.fn(),
    } as never);
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-pin', effect: 'allow', would_have: false, reasons: [] },
    });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceLlmCall({ model: 'gpt-4o-mini' });
    });
    const body = post.mock.calls[0][1] as {
      context: { prompt: Record<string, string>; retrieval: { present: boolean; chunk_count?: number } };
    };
    expect(body.context.prompt).toEqual({
      name: 'refund-policy',
      label: 'production',
      version_id: 'ver-1',
    });
    expect(body.context.retrieval.present).toBe(true);
    expect(body.context.retrieval.chunk_count).toBe(4);
  });

  it('sends the vendor on the LLM check only when given', async () => {
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-vendor', effect: 'allow', would_have: false, reasons: [] },
    });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceLlmCall({ model: 'llama-3.3-70b-versatile' }, 'groq');
      await enforceLlmCall({ model: 'gpt-4o-mini' });
    });
    const contexts = post.mock.calls.map((call) => (call[1] as { context: Record<string, unknown> }).context);
    expect(contexts[0].vendor).toBe('groq');
    expect(contexts[1]).not.toHaveProperty('vendor');
  });

  it('omits prompt fields and does not invent a chunk count', async () => {
    jest.spyOn(spanContext, 'getCurrentSpan').mockReturnValue({
      context: { traceId: 'plain', spanId: 'span', traceFlags: 1 },
      attributes: {},
      setAttribute: jest.fn(),
    } as never);
    const client = axios.create();
    const post = jest.spyOn(client, 'post').mockResolvedValue({
      status: 200,
      data: { id: 'dec-plain', effect: 'allow', would_have: false, reasons: [] },
    });
    _setPepHttpClientForTests(client);
    await runIdentity({ agentId: 'support', pepEnabled: true }, async () => {
      await enforceLlmCall({ model: 'gpt-4o-mini' });
    });
    const body = post.mock.calls[0][1] as { context: Record<string, unknown> };
    expect(body.context.prompt).toBeUndefined();
    expect(body.context.retrieval).toEqual({ present: false });
  });
});

describe('AgentBlockedError extras', () => {
  it('carries decision id, remaining budget, and reasons', () => {
    const err = new AgentBlockedError('spend exceeded cap. remaining budget $0.00. decision dec-1', {
      decisionId: 'dec-1',
      remainingBudgetUsd: 0,
      reasons: ['spend exceeded cap'],
    });
    expect(err.decisionId).toBe('dec-1');
    expect(err.remainingBudgetUsd).toBe(0);
    expect(err.reasons).toEqual(['spend exceeded cap']);
  });

  describe('fail-closed runs', () => {
    const failClosed = { agentId: 'support', pepEnabled: true, pepFailMode: 'closed' as const };

    it('blocks on a transport error', async () => {
      const client = axios.create();
      jest.spyOn(client, 'post').mockRejectedValue(new Error('timeout'));
      _setPepHttpClientForTests(client);

      await runIdentity(failClosed, async () => {
        const err = await enforceLlmCall({ model: 'gpt-4o' }).catch((e) => e);
        expect(err).toBeInstanceOf(AgentBlockedError);
        expect(err.reasons).toEqual(['check_error']);
        expect(err.message).toContain('policy fail mode is closed');
      });
    });

    it('blocks on an HTTP error response', async () => {
      const client = axios.create();
      const httpErr = Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 503 },
      });
      jest.spyOn(client, 'post').mockRejectedValue(httpErr);
      _setPepHttpClientForTests(client);

      await runIdentity(failClosed, async () => {
        const err = await enforceToolCall('issue_refund', { amount: 80 }).catch((e) => e);
        expect(err).toBeInstanceOf(AgentBlockedError);
        expect(err.reasons).toEqual(['check_http_error']);
      });
    });

    it('blocks when credentials are missing', async () => {
      const { loadConfig } = jest.requireMock('../config/config') as { loadConfig: jest.Mock };
      loadConfig.mockReturnValueOnce({ tracing: {} });
      const saved = { key: process.env.TRACCIA_API_KEY, endpoint: process.env.TRACCIA_ENDPOINT };
      delete process.env.TRACCIA_API_KEY;
      delete process.env.TRACCIA_ENDPOINT;
      try {
        await runIdentity(failClosed, async () => {
          const err = await enforceToolCall('search', { q: 'x' }).catch((e) => e);
          expect(err).toBeInstanceOf(GovernanceConfigError);
        });
      } finally {
        if (saved.key !== undefined) process.env.TRACCIA_API_KEY = saved.key;
        if (saved.endpoint !== undefined) process.env.TRACCIA_ENDPOINT = saved.endpoint;
      }
    });

    it('still passes a real allow decision', async () => {
      const client = axios.create();
      jest.spyOn(client, 'post').mockResolvedValue({
        status: 200,
        data: { id: 'dec-ok', effect: 'allow', would_have: false, reasons: [] },
      });
      _setPepHttpClientForTests(client);

      await runIdentity(failClosed, async () => {
        const out = await enforceToolCall('search', { q: 'x' });
        expect(out?.id).toBe('dec-ok');
      });
    });
  });
});

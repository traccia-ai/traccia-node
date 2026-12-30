import * as fs from 'fs';
import * as path from 'path';
import { createHmac } from 'crypto';
import axios, { AxiosInstance } from 'axios';
import { shouldSkipHttp } from '../instrumentation/http-skip';
import { _resetPositionalWarningsForTests, IDEMPOTENCY_SPEC, observe, ObserveOptions, resolveIdempotency } from '../instrumentation/decorator';
import { govern, GovernOptions } from '../governance/govern';
import * as policy from '../governance/policy';
import { coerceKeyTypes, DefiniteFailure, deriveKey, idempotencyKey, Unkeyable } from '../governance/idempotency';
import { markPositional } from '../governance/idempotency-key';
import { AgentBlockedError, ApprovalPending, GovernanceConfigError, IdempotencyRepeatError, pendingToolResult } from '../governance/policy';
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
  _setInFlightClockForTests,
} from '../governance/pep';
import { getAgentId, pepEnabled, pepFailMode, runIdentity } from '../config/runtime-config';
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

  it('blocks by default when the check fails', async () => {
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

    it('counts each Chinese character and Japanese kana', () => {
      expect(estimateTokens({ prompt: '今天天气很好' })).toBe(6);
      expect(estimateTokens({ input: '今日はいい天気' })).toBe(7);
      expect(
        estimateTokens({
          messages: [
            { role: 'system', content: '用 Python 写代码' },
            { role: 'user', content: [{ type: 'text', text: '今天天气很好' }] },
          ],
        })
      ).toBe(11);
      expect(
        estimateTokens({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '今天天气很好' },
                { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
              ],
            },
          ],
        })
      ).toBe(6 + IMAGE_PROMPT_CHARS / 4);
    });

    it('uses the larger of the word count and characters / 4', () => {
      expect(estimateTokens({ prompt: 'a b c d e f' })).toBe(6);
      expect(estimateTokens({ prompt: '오늘 날씨가 좋네요' })).toBe(11);
      expect(estimateTokens({ prompt: 'SDKภาษาไทย' })).toBe(8);
      expect(estimateTokens({ prompt: 'x'.repeat(39) + ' y' })).toBe(10);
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


// Idempotent tool lifecycle (check -> run -> settle), mirroring the Python SDK's tests/test_governance_pep.py.

const IDEM_TOKEN = '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d';
// Python: derive_key('a1', 'issue_refund', {'order_id': 'o1', 'amount': '5'})
const PY_REFUND_KEY = 'idk1_33a9929e50ce1c04b5aa3a93c782d9168a1478f91c126ec4c1ef988879c5c3fe';
// Python: HMAC-SHA256('test-key', PY_REFUND_KEY)
const PY_REFUND_FALLBACK_KEY = 'idk1_5719b8838a8559e7f35c099b72784056c52c4fc7cd82db008614b9d68c7421f3';
const DOWNSTREAM = 'idk1_' + 'b'.repeat(64);
const OBLIGATION = { key: 'idk1_' + '0'.repeat(64), token: IDEM_TOKEN, window_s: 60 };

/** What the dashboard adds when a Block idempotency policy's own deny stopped the call. */
function idemDenied(reasons: string[]): Record<string, string> {
  const reason = reasons.find((r) => r.startsWith('idempotency_') && !r.includes('unkeyable'));
  return reason ? { idempotency_denied: reason } : {};
}

/** The downstream key with no per-attempt key: the call key keyed by the test API key. */
function keyed(callKey: string): string {
  return 'idk1_' + createHmac('sha256', 'test-key').update(callKey).digest('hex');
}

type Reply = { status: number; data?: unknown };

function httpError(status: number, data?: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data },
  });
}

function denyReply(reasons: string[], obligations: Record<string, unknown> = idemDenied(reasons)): Reply {
  return { status: 200, data: { id: 'dec-deny', effect: 'deny', would_have: false, reasons, obligations } };
}

/** Checks answer with an idempotency reservation; settles are recorded and answered (a non-2xx rejects). */
class IdemServer {
  checks: Array<Record<string, any>> = [];
  settles: Array<Record<string, any>> = [];
  check?: Reply | Error; // the answer to every check
  checkScript: Reply[] = []; // answers for the next checks, before the normal reservation
  settleScript: Array<Reply | Error> = []; // answers for the next settles, before { ok: true }
  downstreamKey?: unknown; // the per-attempt key the dashboard hands back
  obligations?: Record<string, unknown>; // replaces the reservation's obligations

  client(): AxiosInstance {
    return {
      post: async (url: string, body: Record<string, any>) => {
        if (url.endsWith('/check')) {
          this.checks.push(body);
          if (this.check instanceof Error) throw this.check;
          if (this.check) return this.check;
          if (this.checkScript.length) return this.checkScript.shift()!;
          const obligations: Record<string, unknown> = {};
          const idem = body.context?.idempotency || {};
          if (idem.key) obligations.idempotency = { key: idem.key, token: IDEM_TOKEN, window_s: 3600 };
          if (this.downstreamKey !== undefined) obligations.idempotency_downstream_key = this.downstreamKey;
          return { status: 200, data: { id: 'dec-idem', effect: 'allow', would_have: false, reasons: [], obligations: this.obligations ?? obligations } };
        }
        this.settles.push(body);
        const reply = this.settleScript.shift() ?? { status: 200, data: { ok: true } };
        if (reply instanceof Error) throw reply;
        if (reply.status < 200 || reply.status >= 300) throw httpError(reply.status, reply.data);
        return { status: reply.status, data: reply.data };
      },
    } as unknown as AxiosInstance;
  }

  /** The client, with each body serialized first, as axios does. */
  wireClient(): AxiosInstance {
    const inner = this.client();
    return {
      post: (url: string, body: unknown) => inner.post(url, JSON.parse(JSON.stringify(body))),
    } as unknown as AxiosInstance;
  }

  outcomes(): string[] {
    return this.settles.map((s) => s.idempotency.outcome);
  }
}

/** A governed idempotent tool; `pep: false` wraps it with observe() for a run with checks off. */
function idemTool<A extends unknown[], R>(
  name: string,
  fn: (this: any, ...args: A) => R,
  opts: Partial<GovernOptions> = {},
  pep = true,
): (this: any, ...args: A) => Promise<Awaited<R>> {
  const options: GovernOptions = { name, asType: 'tool', idempotent: true, ...opts };
  if (pep) return govern(options)(fn);
  const spec = resolveIdempotency(fn, options);
  return observe({ name, asType: 'tool', [IDEMPOTENCY_SPEC]: spec } as ObserveOptions)(fn);
}

function currentSpanAttributes(): Record<string, unknown> {
  return spanContext.getCurrentSpan()!.attributes as Record<string, unknown>;
}

/** In-flight waits on a fake clock: sleeping only advances it, and jitter is off. */
function fakeClock(): { slept: number[] } {
  const clock = { now: 0, slept: [] as number[] };
  _setInFlightClockForTests(
    () => clock.now,
    async (ms: number) => {
      clock.slept.push(ms);
      clock.now += ms;
    },
  );
  return clock;
}

describe('idempotent tools', () => {
  let server: IdemServer;
  let warn: jest.SpyInstance;
  const on = { agentId: 'a1', pepEnabled: true };
  const off = { agentId: 'a1', pepEnabled: false };

  beforeEach(() => {
    jest.spyOn(spanContext, 'getCurrentSpan').mockRestore(); // earlier tests fake the span
    _resetPepStateForTests();
    server = new IdemServer();
    _setPepHttpClientForTests(server.client());
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  // Positional arguments key by name with argNames, as a Python tool with those parameters keys them.
  describe('argNames', () => {
    const K = (args: Record<string, unknown>, fields?: string[]) => deriveKey('a1', 'transfer', args, fields);
    const transfer = (opts: Partial<GovernOptions> = {}) =>
      idemTool('transfer', (..._args: unknown[]) => idempotencyKey(), { argNames: ['account', 'amount'], ...opts });
    const keys = () => server.checks.map((c) => c.context.idempotency?.key ?? c.context.idempotency);
    const positionWarnings = () => warn.mock.calls.filter((c) => String(c[0]).includes('argNames'));

    it('keys positional arguments by name; a declared one left out or null is not keyed', async () => {
      const tool = transfer();
      await runIdentity(on, async () => {
        await tool('A', 10);
        await tool('A');
        await tool('A', null);
      });
      expect(keys()).toEqual([K({ account: 'A', amount: 10 }), K({ account: 'A' }), K({ account: 'A' })]);
    });

    it('leaves out framework plumbing after the declared arguments; an extra data argument is unkeyable', async () => {
      const tool = transfer();
      await runIdentity(on, async () => {
        await tool('A', 10, { toolCallId: 'c1' });
        await tool('A', 10, 'extra').catch(() => undefined);
      });
      expect(keys()[0]).toBe(K({ account: 'A', amount: 10 }));
      expect(server.checks[1].context.idempotency.unkeyable).toContain('argNames');
    });

    it('lets keyFields pick positional arguments by name', async () => {
      const tool = transfer({ keyFields: ['account'] });
      await runIdentity(on, async () => {
        await tool('A', 10);
        await tool('A', 5000);
      });
      expect(keys()).toEqual(Array(2).fill(K({ account: 'A', amount: 10 }, ['account'])));
    });

    it('is checked when the tool is wrapped', () => {
      const wrap = (opts: Record<string, unknown>) => () => govern({ name: 't', asType: 'tool', ...opts })(() => undefined);
      expect(wrap({ argNames: 'account' })).toThrow('argNames');
      expect(wrap({ argNames: ['a', 'a'] })).toThrow('argNames');
      expect(wrap({ argNames: ['a b'] })).toThrow('argNames');
      expect(wrap({ argNames: ['__proto__'] })).toThrow('argNames');
      expect(wrap({ argNames: ['a'], idempotent: true, keyFields: ['b'] })).toThrow('keyFields');
      expect(wrap({ argNames: ['a'], asType: 'span' })).toThrow('argNames');
      expect(wrap({ argNames: ['a'] })).not.toThrow(); // a tool picked in the dashboard may need it
      expect(() => observe({ argNames: ['a'] } as never)).toThrow('govern');
    });

    it('warns once per tool keyed by position without argNames, and not otherwise', async () => {
      _resetPositionalWarningsForTests();
      const bare = idemTool('bare', (..._args: unknown[]) => idempotencyKey());
      const named = transfer();
      const objectTool = idemTool('obj', (_args: { a: number }) => idempotencyKey());
      await runIdentity(on, async () => {
        await bare('A', 10);
        await bare('B', 5);
        await named('A', 10);
        await objectTool({ a: 1 });
      });
      expect(positionWarnings()).toHaveLength(1);
      expect(String(positionWarnings()[0][0])).toContain("'bare'");
    });
  });

  describe('lifecycle', () => {
    it('checks, binds the downstream key across awaits, and commits', async () => {
      const seen: { key?: string; attrs?: Record<string, unknown> } = {};
      const sendEmail = idemTool(
        'send_email',
        async (_args: { to: string; body: string }) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          seen.key = idempotencyKey();
          seen.attrs = currentSpanAttributes();
          return { sent: true };
        },
        { keyFields: ['to'] },
      );
      await runIdentity(on, async () => {
        expect(await sendEmail({ to: 'x@y.z', body: 'hello' })).toEqual({ sent: true });
      });
      expect(server.checks).toHaveLength(1);
      const [check] = server.checks;
      expect(check.action).toEqual({ type: 'tool_call', name: 'send_email', idempotent: true });
      const key = check.context.idempotency.key;
      expect(key).toBe(deriveKey('a1', 'send_email', { to: 'x@y.z' }));
      expect(seen.key).toBe(keyed(key));
      expect(server.settles).toHaveLength(1);
      const [settle] = server.settles;
      // settles name the call key; the tool got the keyed one
      expect(settle.idempotency).toEqual({ key, token: IDEM_TOKEN, window_s: 3600, outcome: 'commit' });
      expect(settle.release).toBe(false);
      expect(settle).not.toHaveProperty('reserved_usd');
      expect(JSON.stringify(settle)).not.toContain('hello');
      expect(seen.attrs!['traccia.idempotency.key']).toBeUndefined(); // the call key never goes on a span
      expect(seen.attrs!['traccia.idempotency.downstream_key']).toBe(keyed(key));
    });

    it('with the PEP disabled, binds the Python SDK fallback key without a check or settle', async () => {
      const refund = idemTool('issue_refund', (_args: { order_id: string; amount: string }) => idempotencyKey(), {}, false);
      const key = await runIdentity(off, () => refund({ order_id: 'o1', amount: '5' }));
      expect(key).toBe(PY_REFUND_FALLBACK_KEY);
      expect(key).toBe(keyed(PY_REFUND_KEY));
      expect(server.checks).toEqual([]);
      expect(server.settles).toEqual([]);
    });

    test.each<[string, (s: IdemServer) => void]>([
      ['the dashboard is unreachable, even with the fail mode open', (s) => { s.check = new Error('connect ECONNREFUSED'); }],
      ['the dashboard says it could not assign the downstream key', (s) => { s.obligations = { idempotency_downstream_key_unknown: true }; }],
    ])('blocks when %s', async (_label, setup) => {
      setup(server);
      const ran: string[] = [];
      const sendEmail = idemTool('send_email', (args: { to: string }) => {
        ran.push(args.to);
      });
      const call = runIdentity({ ...on, pepFailMode: 'open' }, () => sendEmail({ to: 'x@y.z' }));
      await expect(call).rejects.toBeInstanceOf(AgentBlockedError);
      await expect(call).rejects.toMatchObject({ reasons: expect.arrayContaining(['idempotency_downstream_key_unknown']) });
      expect(ran).toEqual([]);
      expect(server.checks).toHaveLength(1);
      expect(server.settles).toEqual([]);
    });

    // Traccia would deny an unkeyable call; without its answer, it must not run unprotected either.
    test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ['a Map argument', {}, { client: new Map(), to: 'x@y.z' }],
      ['a NaN argument', {}, { amount: NaN, to: 'x@y.z' }],
      ['a throwing keyExtra', { keyExtra: () => { throw new RangeError('tenant'); } }, { to: 'x@y.z' }],
    ])('blocks an unkeyable call (%s) when the dashboard is unreachable, even with the fail mode open', async (_label, opts, args) => {
      server.check = new Error('connect ECONNREFUSED');
      const ran: unknown[] = [];
      const sendEmail = idemTool('send_email', (a: Record<string, unknown>) => {
        ran.push(a);
      }, opts);
      const call = runIdentity({ ...on, pepFailMode: 'open' }, () => sendEmail(args));
      await expect(call).rejects.toBeInstanceOf(AgentBlockedError);
      await expect(call).rejects.toMatchObject({ reasons: expect.arrayContaining(['idempotency_downstream_key_unknown']) });
      expect(ran).toEqual([]);
      expect(server.settles).toEqual([]);
    });
  });

  describe('settleByOutcome', () => {
    class ProviderUnavailable extends Error {}
    // [label, options, sync throw?, error, outcome]
    test.each<[string, Partial<GovernOptions>, boolean, unknown, string]>([
      ['a sync DefiniteFailure releases', {}, true, new DefiniteFailure('card declined'), 'release'],
      ['any other error is unconfirmed', {}, false, Object.assign(new Error('declined'), { status: 402 }), 'unconfirmed'],
      ['an error releaseOn accepts releases',
        { releaseOn: (e: unknown) => e instanceof ProviderUnavailable }, false, new ProviderUnavailable('rejected'), 'release'],
      ['an error unconfirmedOn accepts is unconfirmed',
        { unconfirmedOn: (e: unknown) => e instanceof ProviderUnavailable }, false, new ProviderUnavailable('503 after sending'), 'unconfirmed'],
      ['an unconfirmed error with releaseUnconfirmed is abandoned', { releaseUnconfirmed: true }, false, new Error('timeout'), 'abandon'],
      ['an unconfirmedOn hook that throws counts as unconfirmed',
        { unconfirmedOn: (e: unknown) => (e as { response: { status: number } }).response.status === 504 }, false, new Error('card_declined'), 'unconfirmed'],
    ])('%s, and the tool error is rethrown', async (_label, opts, sync, error, outcome) => {
      const charge = idemTool(
        'charge',
        sync
          ? (_args: { amount: number }) => { throw error; }
          : async (_args: { amount: number }) => { await Promise.resolve(); throw error; },
        opts,
      );
      await runIdentity(on, async () => {
        await expect(charge({ amount: 10 })).rejects.toBe(error);
      });
      expect(server.outcomes()).toEqual([outcome]);
      expect(server.settles[0].release).toBe(true); // not a commit: no USD is charged
    });

    test.each([
      ["an inner tool's DefiniteFailure holds the outer tool", false, ['release', 'unconfirmed']],
      ["the outer tool's own DefiniteFailure releases it", true, ['release', 'release']],
    ])('%s', async (_label, wrapOwn, outcomes) => {
      const reserveStock = idemTool('reserve_stock', async (_args: { order: string }) => {
        throw new DefiniteFailure('out of stock');
      });
      const checkout = idemTool('checkout', async (args: { order: string }) => {
        try {
          await reserveStock(args);
        } catch (err) {
          throw wrapOwn ? new DefiniteFailure('nothing charged', { cause: err }) : err;
        }
      });
      await runIdentity(on, async () => {
        await expect(checkout({ order: 'o1' })).rejects.toBeInstanceOf(DefiniteFailure);
      });
      expect(server.outcomes()).toEqual(outcomes);
    });

    it('refuses a returned generator and never commits it', async () => {
      const sendBatch = idemTool('send_batch', (args: { batch: string[] }) => (function* () { yield* args.batch; })());
      await runIdentity(on, async () => {
        await expect(sendBatch({ batch: ['a'] })).rejects.toThrow('cannot return generators');
      });
      expect(server.outcomes()).toEqual(['unconfirmed']);
    });
  });

  describe('settle replies', () => {
    const down = () => new Error('settle down'); // no answer: tried once more
    // [label, settle answers, tool throws?, settles sent, stamped settle_failed?]
    test.each<[string, Array<Reply | Error>, boolean, number, boolean]>([
      ['ok true', [], false, 1, false],
      ['a 409, lost without a retry', [{ status: 409, data: { detail: 'bad token' } }], false, 1, true],
      ['ok false, lost without a retry', [{ status: 200, data: { ok: false } }], false, 1, true],
      ['a 503, then ok', [{ status: 503 }], false, 2, false],
      ['no answer twice, which never masks the tool error', [down(), down()], true, 2, true],
    ])('a settle answered with %s', async (_label, script, throws, sent, stamped) => {
      server.settleScript = script;
      const boom = new TypeError('boom');
      let attrs: Record<string, unknown> = {};
      const sendEmail = idemTool('send_email', (_args: { to: string }) => {
        attrs = currentSpanAttributes();
        if (throws) throw boom;
        return 'ok';
      });
      const result = runIdentity(on, () => sendEmail({ to: 'x@y.z' }));
      if (throws) await expect(result).rejects.toBe(boom);
      else await expect(result).resolves.toBe('ok');
      expect(server.outcomes()).toEqual(Array(sent).fill(throws ? 'unconfirmed' : 'commit'));
      expect(attrs['traccia.idempotency.settle_failed']).toBe(stamped ? true : undefined);
    });

    const NO_USAGE = { model: undefined, vendor: undefined, input_tokens: undefined, output_tokens: undefined };
    // [label, decision, options, the post rejects?, bodies sent]
    test.each<[string, Record<string, unknown>, Parameters<typeof settlePolicy>[1], boolean, Array<Record<string, unknown>>]>([
      ['an LLM release, once and without idempotency', { obligations: { reserved_usd: 0.25 } }, { release: true }, true,
        [{ agent_id: 'support', trace_id: undefined, reserved_usd: 0.25, actual_usd: undefined, release: true, ...NO_USAGE }]],
      ['an idempotency release that also reserved USD', { obligations: { idempotency: OBLIGATION, reserved_usd: 0.5 } }, { release: true }, false,
        [{ agent_id: 'support', trace_id: undefined, reserved_usd: 0.5, actual_usd: undefined, release: true, ...NO_USAGE, idempotency: { ...OBLIGATION, outcome: 'release' } }]],
    ])('settlePolicy sends %s', async (_label, decision, opts, rejects, bodies) => {
      const post = jest.fn(async () => {
        if (rejects) throw new Error('down');
        return { status: 200, data: { ok: true } };
      });
      _setPepHttpClientForTests({ post } as unknown as AxiosInstance);
      await runIdentity({ agentId: 'support', pepEnabled: true }, () => settlePolicy(decision, opts));
      expect(post.mock.calls.map((call) => (call as unknown[])[1])).toStrictEqual(bodies);
    });
  });

  describe('definitionValidation', () => {
    const fn = async (_args: { order_id: string }) => undefined;
    function* gen() {
      yield 1;
    }
    type Decorate = (target: unknown, ...rest: unknown[]) => unknown;
    const id = { name: 'r', asType: 'tool' as const, idempotent: true };

    // [label, options, wrap (default: a function), the error it throws or null]
    test.each<[string, GovernOptions, ((d: Decorate) => unknown) | null, [ErrorConstructor | TypeErrorConstructor, string] | null]>([
      ['keyFields without idempotent', { asType: 'tool', keyFields: ['to'] }, null, [Error, 'keyFields requires idempotent: true']],
      ['an unconfirmedOn that is not a function', { ...id, unconfirmedOn: 'x' as never }, null, [TypeError, 'unconfirmedOn must be a function']],
      ['an async releaseOn', { ...id, releaseOn: (async () => true) as never }, null, [TypeError, 'not a promise']],
      ['both unconfirmedOn and releaseUnconfirmed', { ...id, unconfirmedOn: () => true, releaseUnconfirmed: true }, null, [Error, 'not both']],
      ['an unknown idempotencyScope', { ...id, idempotencyScope: 'org' as never }, null, [Error, 'idempotencyScope']],
      ['an async keyExtra', { ...id, keyExtra: async () => 'acct' }, null, [TypeError, 'not a promise']],
      ['a keyTypes kind that is not a type', { ...id, keyTypes: { a: 'text' as never } }, null, [Error, 'keyTypes']],
      ['keyFields of numbers', { ...id, keyFields: [1] as never }, null, [Error, 'keyFields must be an array of field names']],
      ['an inFlightWaitMs string', { ...id, inFlightWaitMs: '300' as never }, null, [TypeError, 'inFlightWaitMs']],
      ['an idempotent span decorated the TC39 way', { name: 'r', asType: 'span', idempotent: true },
        (d) => d(function () { return 1; }, { kind: 'method', name: 'r' }), [Error, "idempotent requires asType 'tool'"]],
      ['a generator', id, (d) => d(gen), [TypeError, 'cannot be generators']],
      ['an unnamed tool', { asType: 'tool', idempotent: true }, null, [Error, 'need a name']],
      ['a target that is not a function', id, (d) => d(42), [TypeError, 'could not wrap this target']],
      ['a single keyFields string', { ...id, keyFields: 'to' as never }, null, null],
    ])('%s', (_label, opts, wrap, expected) => {
      const define = () => (wrap ?? ((d: Decorate) => d(fn)))(govern(opts) as unknown as Decorate);
      if (expected === null) {
        expect(define).not.toThrow();
        return;
      }
      expect(define).toThrow(expected[1]);
      expect(define).toThrow(expected[0]);
    });
  });

  // The calls shared with the Python SDK: a tool taking one object keys what the call passed,
  // null left out, so both SDKs give the same key for the same call.
  describe('shared call vectors', () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures', 'idempotency_vectors.json'), 'utf8'),
    ) as {
      calls: Array<{
        name: string; tool: string; params: Array<{ name: string }>; key_fields?: string[];
        passed?: Record<string, unknown>; positional?: unknown[]; keyed: Record<string, unknown>;
      }>;
    };
    test.each(fixture.calls.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
      // A positional call names its parameters with argNames, as the Python function declares them.
      const opts: Partial<GovernOptions> = {
        ...(c.key_fields ? { keyFields: c.key_fields } : {}),
        ...(c.positional ? { argNames: c.params.map((p) => p.name) } : {}),
      };
      const tool = idemTool(c.tool, (..._args: unknown[]) => idempotencyKey(), opts);
      await runIdentity(on, () => (c.positional ? tool(...c.positional) : tool(c.passed)));
      expect(server.checks[0].context.idempotency.key).toBe(deriveKey('a1', c.tool, c.keyed));
    });
  });

  describe('keyingThroughTheDecorator', () => {
    const K = (args: Record<string, unknown>) => deriveKey('a1', 't', args);
    // Positional calls are keyed as { args: [...] } marked positional, apart from an object spelling that out.
    const P = (positional: unknown[]) => deriveKey('a1', 't', markPositional({ args: positional }));
    const noop = async () => undefined;
    class RuntimeContext { registry = new Map(); }
    class Mastra { agents = {}; }
    const typed = { order_id: '123', amount: 10.5, refund_all: true };
    const keyTypes = { order_id: 'string', amount: 'number', refund_all: 'boolean' } as const;
    type Sent = string | { unkeyable: string };
    const unkeyable = (reason: string): Sent => ({ unkeyable: reason });

    // [label, options, the calls' arguments, what each call is keyed as]
    test.each<[string, Partial<GovernOptions>, () => unknown[][], Sent[]]>([
      ['no arguments', {}, () => [[]], [K({})]],
      ['the first object only, whatever a framework passes after it', {},
        () => [[{ order_id: 'o1' }], [{ order_id: 'o1' }, { toolCallId: 'c1', abortSignal: new AbortController().signal }]],
        Array(2).fill(K({ order_id: 'o1' }))],
      ['a first argument that is not an object, whatever follows', {},
        () => [['order_1', { toolCall: { id: 'A' } }], ['order_1']], Array(2).fill(P(['order_1']))],
      ['positional data arguments after one that is not an object, up to the first object', {},
        () => [['A', 10], ['A', 5000], ['A', 10, { toolCallId: 'x' }, 7], ['A', null, true]],
        [P(['A', 10]), P(['A', 5000]), P(['A', 10]), P(['A', null, true])]],
      ['data after a plain-object input, so the two transfers differ', {},
        () => [[{ to: 'A' }, 10], [{ to: 'A' }, 5000], [{ to: 'A' }, 10, { toolCallId: 'c1' }]],
        [P([{ to: 'A' }, 10]), P([{ to: 'A' }, 5000]), P([{ to: 'A' }, 10])]],
      ['a data object after a first argument that is not an object', {},
        () => [['A', { amount: 10 }], ['A', { amount: 5000 }]],
        [P(['A', { amount: 10 }]), P(['A', { amount: 5000 }])]],
      ['with keyFields, the first object only', { keyFields: ['to'] },
        () => [[{ to: 'A', note: 'x' }, 10], [{ to: 'A', note: 'y' }, 5000]], Array(2).fill(deriveKey('a1', 't', { to: 'A', note: 'x' }, ['to']))],
      ['an MCP request extra (a tool with no input schema), like no argument', {},
        () => [[{ signal: new AbortController().signal, sessionId: 's1', requestId: 1, sendNotification: noop }]], [K({})]],
      ["a Mastra tool by its context", {},
        () => [[{ context: { order_id: 'o_1' }, runtimeContext: new RuntimeContext(), mastra: new Mastra(), threadId: 't1' }]], [K({ order_id: 'o_1' })]],
      ['drifting argument types alike with keyTypes', { keyTypes },
        () => [[typed], [{ order_id: 123, amount: '10.50', refund_all: 'TRUE' }]], Array(2).fill(K(coerceKeyTypes(typed, keyTypes)))],
      ['an unkeyable argument: unkeyable, with its reason', {}, () => [[{ client: new Map(), to: 'x@y.z' }]], [unkeyable('client is Map')]],
      ['keyFields with a string argument: unkeyable', { keyFields: ['to'] }, () => [['x@y.z']], [unkeyable('keyFields needs an object as the first argument, or argNames')]],
      // only the error's type goes on the wire, never its message
      ['a throwing keyExtra: unkeyable by its type',
        { keyExtra: () => { throw new RangeError('secret-tenant-id'); } }, () => [[{ order_id: 'o1' }]], [unkeyable('RangeError while computing keyExtra')]],
    ])('keys %s', async (_label, opts, calls, expected) => {
      let ran = 0;
      const tool = idemTool('t', (..._args: unknown[]) => {
        ran += 1;
        return idempotencyKey(); // throws the Unkeyable for an unkeyable call
      }, opts);
      const results: unknown[] = [];
      await runIdentity(on, async () => {
        for (const args of calls()) results.push(await tool(...args).catch((e: unknown) => e));
      });
      expect(ran).toBe(expected.length); // an unkeyable call still runs
      expect(server.checks.map((c) => c.context.idempotency)).toEqual(
        expected.map((e) => ({ ...(typeof e === 'string' ? { key: e, fallback_key: keyed(e) } : e), source: 'code', in_code: true })),
      );
      results.forEach((result, i) => {
        const e = expected[i];
        if (typeof e === 'string') {
          expect(result).toBe(keyed(e));
        } else {
          expect(result).toBeInstanceOf(Unkeyable);
          expect((result as Error).message).toBe(e.unkeyable);
        }
      });
      // nothing was reserved for an unkeyable call, so nothing is settled
      expect(server.settles).toHaveLength(expected.filter((e) => typeof e === 'string').length);
    });
  });

  describe('downstream key', () => {
    test.each([
      ['a valid per-attempt key is passed downstream', DOWNSTREAM, DOWNSTREAM],
      ['a malformed key falls back to the keyed call key', 'idk1_short', undefined],
    ])('%s', async (_label, fromCheck, expected) => {
      let key: string | undefined;
      const charge = idemTool('charge', async (_args: { amount: number }) => {
        key = idempotencyKey();
      });
      server.downstreamKey = fromCheck;
      await runIdentity(on, () => charge({ amount: 10 }));
      const callKey = server.checks[0].context.idempotency.key;
      expect(key).toBe(expected ?? keyed(callKey));
      expect(server.settles[0].idempotency.key).toBe(callKey); // settles still name the call key
    });
  });

  describe('denials', () => {
    // [label, check reasons, obligations, the IdempotencyRepeatError or null for a plain AgentBlockedError]
    test.each<[string, string[], Record<string, unknown> | undefined, { reason: string; alreadyDone: boolean } | null]>([
      ['a repeat says the call was already done', ['idempotency_repeat'], undefined, { reason: 'idempotency_repeat', alreadyDone: true }],
      ['an unconfirmed call is not known to be done', ['idempotency_unconfirmed'], undefined, { reason: 'idempotency_unconfirmed', alreadyDone: false }],
      // an Observe policy's idempotency reason beside another policy's Block: no idempotency_denied
      ['an observed repeat beside another policy blocks plainly', ['Spend cap exceeded', 'idempotency_repeat'], {}, null],
    ])('%s', async (_label, reasons, obligations, repeat) => {
      server.check = denyReply(reasons, obligations);
      let ran = false;
      const charge = idemTool('charge', (_args: { amount: number }) => {
        ran = true;
      });
      const error = await Promise.resolve(runIdentity(on, () => charge({ amount: 10 }))).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentBlockedError);
      if (repeat) expect(error).toMatchObject({ name: 'IdempotencyRepeatError', ...repeat });
      else expect(error).not.toBeInstanceOf(IdempotencyRepeatError);
      expect(ran).toBe(false);
      expect(server.settles).toEqual([]);
    });
  });

  describe('inFlight', () => {
    let clock: { slept: number[] };
    beforeEach(() => {
      clock = fakeClock();
    });
    const IN_FLIGHT = denyReply(['idempotency_in_flight']);
    // [label, check answers before the reservation, inFlightWaitMs, sleeps, the repeat error or null when it ran]
    test.each<[string, Reply[], number | undefined, number[], { reason: string; alreadyDone: boolean } | null]>([
      ['the first call failed: waits, then runs', [IN_FLIGHT, IN_FLIGHT], undefined, [500, 1000], null],
      ['the first call succeeded: waits, then repeats', [IN_FLIGHT, denyReply(['idempotency_repeat'])], undefined, [500], { reason: 'idempotency_repeat', alreadyDone: true }],
      ['still in flight: gives up after inFlightWaitMs', Array(50).fill(IN_FLIGHT), 5000, [500, 1000, 2000, 1500], { reason: 'idempotency_in_flight', alreadyDone: false }],
    ])('%s', async (_label, script, inFlightWaitMs, slept, repeat) => {
      server.checkScript = [...script];
      const ran: number[] = [];
      const charge = idemTool('charge', (args: { amount: number }) => {
        ran.push(args.amount);
        return 'charged';
      }, inFlightWaitMs === undefined ? {} : { inFlightWaitMs });
      const result = await Promise.resolve(runIdentity(on, () => charge({ amount: 10 }))).catch((e: unknown) => e);
      expect(clock.slept).toEqual(slept);
      // each re-check is flagged, so the server does not count it as another call
      expect(server.checks.map((c) => c.context.idempotency.recheck)).toEqual([undefined, ...slept.map(() => true)]);
      if (repeat) {
        expect(result).toMatchObject(repeat);
        expect(ran).toEqual([]);
      } else {
        expect(result).toBe('charged');
        expect(server.outcomes()).toEqual(['commit']);
      }
    });

    // The last pause is cut short to end at the deadline, so the whole wait is used (not ~half of it).
    test.each<[string, number | undefined, number]>([
      ['a 3000 ms wait', 3000, 3000],
      ['the default 30 s wait', undefined, 30000],
      ['a 0 ms wait', 0, 0],
    ])('waits the full inFlightWaitMs, then stops: %s', async (_label, inFlightWaitMs, total) => {
      server.checkScript = Array(200).fill(IN_FLIGHT);
      const charge = idemTool('charge', (_args: { amount: number }) => 'charged', inFlightWaitMs === undefined ? {} : { inFlightWaitMs });
      const result = await Promise.resolve(runIdentity(on, () => charge({ amount: 10 }))).catch((e: unknown) => e);
      expect(result).toMatchObject({ reason: 'idempotency_in_flight', alreadyDone: false });
      const waited = clock.slept.reduce((a, b) => a + b, 0);
      expect(Math.abs(waited - total)).toBeLessThanOrEqual(1);
      if (total === 0) expect(clock.slept).toEqual([]);
      // one check after the final pause, none after the deadline
      expect(server.checks).toHaveLength(clock.slept.length + 1);
    });

    it('fails at once, without waiting, when a tool calls itself with the same key under Block', async () => {
      const key = deriveKey('a1', 'refund', { order_id: 'o1' });
      server.checkScript = [
        { status: 200, data: { id: 'd1', effect: 'allow', would_have: false, reasons: [], obligations: { idempotency: { key, token: IDEM_TOKEN, window_s: 3600 } } } },
        IN_FLIGHT,
      ];
      // eslint-disable-next-line prefer-const
      let refund: (args: { order_id: string; depth?: number }) => Promise<string>;
      refund = idemTool(
        'refund',
        async (args: { order_id: string; depth?: number }) => ((args.depth ?? 0) === 0 ? refund({ order_id: args.order_id, depth: 1 }) : 'inner'),
        { keyFields: ['order_id'], inFlightWaitMs: 30000 },
      );
      const err = await Promise.resolve(runIdentity(on, () => refund({ order_id: 'o1' }))).catch((e: unknown) => e);
      expect((err as IdempotencyRepeatError).reason).toBe('idempotency_in_flight');
      expect(clock.slept).toEqual([]); // no wait on its own reservation
    });
  });

  describe('arguments JSON cannot encode', () => {
    const closed = { ...on, pepFailMode: 'closed' as const };

    beforeEach(() => _setPepHttpClientForTests(server.wireClient()));

    it('runs a tool given a bigint, or a circular client excluded by keyFields, and posts the check', async () => {
      class SmtpClient {
        self: SmtpClient = this;
        token = 'sk_live_secret';
      }
      const charge = idemTool('charge', async (_args: { n: bigint }) => idempotencyKey());
      const sendEmail = idemTool('send_email', async (_args: { to: string; client: SmtpClient }) => idempotencyKey(), { keyFields: ['to'] });
      expect(await runIdentity(closed, () => charge({ n: 5n }))).toBe(keyed(deriveKey('a1', 'charge', { n: 5n })));
      const key = await runIdentity(closed, () => sendEmail({ to: 'x@y.z', client: new SmtpClient() }));
      expect(key).toBe(keyed(deriveKey('a1', 'send_email', { to: 'x@y.z' })));
      expect(server.checks.map((c) => c.context.input)).toEqual([{ n: '5' }, { to: 'x@y.z', client: '<SmtpClient>' }]);
      expect(JSON.stringify(server.checks)).not.toContain('sk_live');
    });
  });

  describe('governed tools', () => {
    let status: jest.SpyInstance;
    let savedAgent: string | undefined;
    beforeEach(() => {
      status = jest.spyOn(policy, 'checkAgentStatus').mockResolvedValue(undefined);
      savedAgent = process.env.TRACCIA_AGENT_ID;
      process.env.TRACCIA_AGENT_ID = 'a1'; // the agent a run outside any other runs as
    });
    afterEach(() => {
      status.mockRestore();
      if (savedAgent === undefined) delete process.env.TRACCIA_AGENT_ID;
      else process.env.TRACCIA_AGENT_ID = savedAgent;
    });

    /** What a tool sees of the run it is called in. */
    const seenRun = () => ({ pep: pepEnabled(), agent: getAgentId() ?? process.env.TRACCIA_AGENT_ID, mode: pepFailMode() });
    type Seen = ReturnType<typeof seenRun> & { key: string };
    const runOf = ({ pep, agent, mode }: Seen) => ({ pep, agent, mode });
    const statusCalls = () => status.mock.calls.map((call) => call[0]);
    const body = async () => {
      await Promise.resolve();
      return { ...seenRun(), key: idempotencyKey() };
    };
    const refundTool = (opts: Partial<GovernOptions> = {}) =>
      govern({ name: 'refund', asType: 'tool', idempotent: true, ...opts })(body) as (args: { order_id: string }) => Promise<Seen>;

    it('gives an idempotent tool called outside any run its key, as a run of its own', async () => {
      const refund = refundTool();
      const seen = await refund({ order_id: 'o1' });
      const callKey = deriveKey('a1', 'refund', { order_id: 'o1' });
      expect(seen.key).toBe(keyed(callKey));
      expect(runOf(seen)).toEqual({ pep: true, agent: 'a1', mode: undefined });
      expect(server.checks.map((c) => c.context.idempotency.key)).toEqual([callKey]);
      expect(server.outcomes()).toEqual(['commit']);
      expect(statusCalls()).toEqual(['a1']);
      expect(pepEnabled()).toBe(false); // the run ended with the call
    });

    it('a tool inside a governed run joins it: no status check of its own', async () => {
      const refund = refundTool();
      const run = govern({ agentId: 'agent-a', policyFailMode: 'open' })(
        async () => [await refund({ order_id: 'o1' }), await refund({ order_id: 'o2' })],
      );
      const seen: Seen[] = await run();
      expect(statusCalls()).toEqual(['agent-a']);
      expect(seen.map(runOf)).toEqual(Array(2).fill({ pep: true, agent: 'agent-a', mode: 'open' }));
      expect(seen[0].key).toBe(keyed(deriveKey('agent-a', 'refund', { order_id: 'o1' })));
      expect(server.outcomes()).toEqual(['commit', 'commit']);
    });

    // [label, the tool's own override, its status call, what the tool sees]
    test.each<[string, Partial<GovernOptions>, unknown[], ReturnType<typeof seenRun>]>([
      ['agentId', { agentId: 'agent-b' }, ['agent-b', { policyFailMode: undefined }, true], { pep: true, agent: 'agent-b', mode: 'open' }],
      ['policyFailMode', { policyFailMode: 'closed' }, ['agent-a', { policyFailMode: 'closed' }, true], { pep: true, agent: 'agent-a', mode: 'closed' }],
    ])('a tool with its own %s inside a governed run is its own run', async (_what, opts, call, run) => {
      const refund = refundTool(opts);
      const seen: Seen = await govern({ agentId: 'agent-a', policyFailMode: 'open' })(async () => refund({ order_id: 'o1' }))();
      expect(status.mock.calls).toEqual([['agent-a', { policyFailMode: 'open' }, true], call]);
      expect(runOf(seen)).toEqual(run);
    });

    it('keys a governed tool attached to a class after its definition by its own this', async () => {
      class Payments {
        constructor(public accountId: string) {}
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Payments.prototype as any).refund = govern({
        name: 'refund',
        asType: 'tool',
        idempotent: true,
        keyExtra(this: Payments) {
          return { account: this.accountId };
        },
      })(function (this: Payments, _args: { order_id: string }) {
        return `${this.accountId}:${idempotencyKey()}`;
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const refund = (account: string): Promise<string> => (new Payments(account) as any).refund({ order_id: 'o1' });
      const [a, b] = await govern({ agentId: 'a1' })(async () => [await refund('acct_1'), await refund('acct_2')])();
      for (const [got, account] of [[a, 'acct_1'], [b, 'acct_2']]) {
        expect(got).toBe(`${account}:${keyed(deriveKey('a1', 'refund', { order_id: 'o1' }, undefined, { account }))}`);
      }
    });

    // What TypeScript 5 emits without experimentalDecorators: decorator(method, context).
    type Tc39 = (fn: AnyMethod, ctx: { kind: string; name: string }) => AnyMethod;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type AnyMethod = (this: any, ...args: any[]) => any;

    test.each<[string, GovernOptions]>([
      ['a plain govern', {}],
      ['a named span', { name: 'step', asType: 'span' }],
      ['an override', { agentId: 'agent-b' }],
    ])('governs a TC39 method under %s, like a legacy one', async (_label, opts) => {
      const method = function (this: unknown) {
        return 'r';
      };
      const wrapped = (govern(opts) as unknown as Tc39)(method, { kind: 'method', name: 'step' });
      expect(await wrapped.call({})).toBe('r');
      expect(statusCalls()).toEqual([opts.agentId ?? 'a1']);
    });

    it('refuses a TC39 target it cannot govern, rather than leave it ungoverned', () => {
      expect(() => (govern() as unknown as Tc39)(function () { return 1; }, { kind: 'getter', name: 'x' })).toThrow('not a getter');
    });

    it('wraps a governed tool decorated the TypeScript 5 (TC39) way', async () => {
      const method = async function (this: unknown, _args: { order_id: string }) {
        return idempotencyKey();
      };
      const wrapped = (govern({ name: 'refund', asType: 'tool', idempotent: true }) as unknown as Tc39)(method, { kind: 'method', name: 'refund' });
      expect(await wrapped.call({}, { order_id: 'o1' })).toBe(keyed(deriveKey('a1', 'refund', { order_id: 'o1' })));
      expect(server.outcomes()).toEqual(['commit']);
    });
  });
});

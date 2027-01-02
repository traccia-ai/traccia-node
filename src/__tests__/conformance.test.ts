/**
 * SDK spans checked against the Gateway-SDK parity spec (conformance/spec_v1.json).
 *
 * Each scenario (plain, streamed, tool call, denied, provider error, cached tokens) runs through
 * the SDK's own wrappers for OpenAI, Anthropic and Gemini, with the providers mocked, and every
 * span the SDK exports is checked against the rules that apply. traccia-gateway and traccia-py
 * check the same rules and version; each repo lists its own known gaps.
 *
 * A known gap is listed in the spec file's expected_failures with its bug and story. It must fail
 * with an assertion error: once a change fixes it, this suite fails until its entry is removed.
 */
import { AssertionError, strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { startTracing, stopTracing } from '../auto';
import { observe } from '../instrumentation/decorator';
import { patchOpenAI } from '../instrumentation/openai';
import { patchAnthropic } from '../instrumentation/anthropic';
import { wrapGeminiInteractionsCreate } from '../instrumentation/gemini';
import { _resetPepStateForTests, _setPepHttpClientForTests } from '../governance/pep';
import { AgentBlockedError } from '../governance/policy';
import { runIdentity } from '../config/runtime-config';
import { ISpan, ISpanExporter, SpanStatus } from '../types';

type Attrs = Record<string, unknown>;
type Gap = { rule: string; providers: string[]; scenarios: string[]; bug: string; story: string; note: string };

const SPEC = JSON.parse(fs.readFileSync(path.join(__dirname, 'conformance', 'spec_v1.json'), 'utf8')) as {
    version: string;
    rules: Record<string, string>;
    expected_failures: Gap[];
};
const AGENT_ID = 'conformance-bot';
const PROVIDERS = ['openai', 'anthropic', 'google'] as const;
type Provider = (typeof PROVIDERS)[number];
const SCENARIOS = ['plain', 'streamed', 'tool_call', 'denied', 'provider_error', 'cached'] as const;
type Scenario = (typeof SCENARIOS)[number];
const SUCCESS = new Set<Scenario>(['plain', 'streamed', 'tool_call', 'cached']);
const VENDOR: Record<Provider, string> = { openai: 'openai', anthropic: 'anthropic', google: 'google_gemini' };
const REQUESTED: Record<Provider, string> = {
    openai: 'gpt-4o-mini', anthropic: 'claude-haiku-4-5', google: 'gemini-2.5-flash',
};
const RAN_MODEL: Record<Provider, string> = {
    openai: 'gpt-4o-mini-2024-07-18', anthropic: 'claude-haiku-4-5-20251001', google: 'gemini-2.5-flash-001',
};
const TOOL = { name: 'get_weather', args: { city: 'Paris' }, result: 'sunny' };
const ERROR_MESSAGE = 'Rate limit reached';
const MESSAGES = [{ role: 'user' as const, content: 'hi' }];

const sse = (data: unknown, event?: string): string =>
    `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

// Usage every provider reports: 12 in and 2 out; cached: 100 in, 80 of them cache reads (and for
// Anthropic, which counts them apart, 20 uncached, 80 read and 10 written). Same as the gateway's.

function openaiAnswer(scenario: Scenario): [number, unknown] {
    let usage: Attrs = { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 };
    let message: Attrs = { role: 'assistant', content: 'Hello' };
    if (scenario === 'cached') {
        usage = { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102, prompt_tokens_details: { cached_tokens: 80 } };
    }
    if (scenario === 'tool_call') {
        message = {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: TOOL.name, arguments: JSON.stringify(TOOL.args) } }],
        };
    }
    if (scenario === 'provider_error') {
        return [429, { error: { message: ERROR_MESSAGE, type: 'rate_limit_exceeded' } }];
    }
    if (scenario === 'streamed') {
        const chunk = { id: 'c', object: 'chat.completion.chunk', created: 0, model: RAN_MODEL.openai };
        return [200, [
            sse({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' } }] }),
            sse({ ...chunk, choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: 'stop' }] }),
            sse({ ...chunk, choices: [], usage }),
            sse('[DONE]'),
        ].join('')];
    }
    return [200, {
        id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: RAN_MODEL.openai,
        choices: [{ index: 0, message, finish_reason: 'stop' }], usage,
    }];
}

function anthropicAnswer(scenario: Scenario): [number, unknown] {
    let usage: Attrs = { input_tokens: 12, output_tokens: 2 };
    let content: Attrs[] = [{ type: 'text', text: 'Hello' }];
    if (scenario === 'cached') {
        usage = { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 };
    }
    if (scenario === 'tool_call') {
        content = [{ type: 'tool_use', id: 'toolu_1', name: TOOL.name, input: TOOL.args }];
    }
    if (scenario === 'provider_error') {
        return [429, { type: 'error', error: { type: 'rate_limit_error', message: ERROR_MESSAGE } }];
    }
    if (scenario === 'streamed') {
        const message = {
            id: 'msg_1', type: 'message', role: 'assistant', model: RAN_MODEL.anthropic, content: [],
            stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
        };
        return [200, [
            sse({ type: 'message_start', message }, 'message_start'),
            sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
            sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } }, 'content_block_delta'),
            sse({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
            sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
                'message_delta'),
            sse({ type: 'message_stop' }, 'message_stop'),
        ].join('')];
    }
    return [200, {
        id: 'msg_1', type: 'message', role: 'assistant', model: RAN_MODEL.anthropic,
        content, stop_reason: 'end_turn', stop_sequence: null, usage,
    }];
}

class GeminiRateLimit extends Error {
    code = 429;
}

/** A google-genai Interaction: the object the SDK's Gemini wrapper reads. */
function geminiAnswer(scenario: Scenario): unknown {
    let usage: Attrs = { total_input_tokens: 12, total_output_tokens: 2, total_tokens: 14 };
    let text: string | undefined = 'Hello';
    let outputs: Attrs[] = [];
    if (scenario === 'cached') {
        usage = { total_input_tokens: 100, total_output_tokens: 2, total_cached_tokens: 80, total_tokens: 102 };
    }
    if (scenario === 'tool_call') {
        text = undefined;
        outputs = [{ type: 'function_call', id: 'fc_1', name: TOOL.name, arguments: TOOL.args }];
    }
    if (scenario === 'provider_error') {
        throw new GeminiRateLimit(ERROR_MESSAGE);
    }
    const interaction = { id: 'interaction-1', model: RAN_MODEL.google, status: 'completed', output_text: text, outputs, usage };
    if (scenario === 'streamed') {
        return (async function* () {
            yield { event_type: 'interaction.complete', interaction };
        })();
    }
    return interaction;
}

function fakeFetch([status, body]: [number, unknown]) {
    return async (): Promise<Response> =>
        typeof body === 'string'
            ? new Response(body, { status, headers: { 'content-type': 'text/event-stream' } })
            : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const getWeather = observe({ name: TOOL.name, asType: 'tool' })(async (city: string) => {
    void city;
    return TOOL.result;
});

async function drain(result: unknown): Promise<void> {
    if (result && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
        for await (const chunk of result as AsyncIterable<unknown>) {
            void chunk;
        }
    }
}

async function callOpenAI(scenario: Scenario): Promise<void> {
    const client = new OpenAI({ apiKey: 'fixture-key', maxRetries: 0, fetch: fakeFetch(openaiAnswer(scenario)) });
    const stream = scenario === 'streamed';
    await drain(await client.chat.completions.create({
        model: REQUESTED.openai, messages: MESSAGES,
        ...(stream ? { stream: true as const, stream_options: { include_usage: true } } : {}),
    }));
}

async function callAnthropic(scenario: Scenario): Promise<void> {
    const client = new Anthropic({ apiKey: 'fixture-key', maxRetries: 0, fetch: fakeFetch(anthropicAnswer(scenario)) });
    const stream = scenario === 'streamed';
    await drain(await client.messages.create({
        model: REQUESTED.anthropic, max_tokens: 64, messages: MESSAGES, ...(stream ? { stream: true as const } : {}),
    }));
}

async function callGoogle(scenario: Scenario): Promise<void> {
    // Stands in for google-genai's Interactions resource, wrapped as patchGemini wraps it.
    const interactions = { create: async (): Promise<unknown> => geminiAnswer(scenario) };
    const create = wrapGeminiInteractionsCreate(interactions.create, interactions);
    await drain(await create({ model: REQUESTED.google, input: 'hi', ...(scenario === 'streamed' ? { stream: true } : {}) }));
}

const CALLS: Record<Provider, (scenario: Scenario) => Promise<void>> = {
    openai: callOpenAI, anthropic: callAnthropic, google: callGoogle,
};

function denyingPolicyClient() {
    const client = axios.create();
    jest.spyOn(client, 'post').mockResolvedValue({
        status: 200,
        data: { id: 'dec-1', effect: 'deny', would_have: false, reasons: ['over budget'], policy_ids: ['p1'], obligations: {} },
    });
    return client;
}

/** Make one call through the SDK, as an app would, and return every span it exported. */
async function runScenario(provider: Provider, scenario: Scenario): Promise<ISpan[]> {
    const spans: ISpan[] = [];
    const exporter: ISpanExporter = {
        export: (batch) => {
            spans.push(...batch);
            return true;
        },
        shutdown: () => undefined,
    };
    await startTracing({
        exporter, useOtlp: false, enableConsoleExporter: false, enableMetrics: false, loadEnv: false,
        agentId: AGENT_ID, apiKey: 'fixture-key', endpoint: 'http://127.0.0.1:9/v2/traces',
    });
    try {
        expect(patchOpenAI()).toBe(true);
        expect(patchAnthropic()).toBe(true);
        let outcome: 'ok' | 'denied' | 'provider_error';
        try {
            if (scenario === 'denied') {
                _setPepHttpClientForTests(denyingPolicyClient());
                await runIdentity({ agentId: AGENT_ID, pepEnabled: true }, () => CALLS[provider](scenario));
            } else {
                await CALLS[provider](scenario);
            }
            outcome = 'ok';
            if (scenario === 'tool_call') {
                await getWeather(TOOL.args.city);
            }
        } catch (error) {
            if (error instanceof AgentBlockedError) {
                outcome = 'denied';
            } else if (error instanceof OpenAI.APIError || error instanceof Anthropic.APIError || error instanceof GeminiRateLimit) {
                outcome = 'provider_error';
            } else {
                throw error;
            }
        }
        expect(outcome).toBe(SUCCESS.has(scenario) ? 'ok' : scenario);
    } finally {
        await stopTracing();
        _resetPepStateForTests();
    }
    return spans;
}

const attrs = (span: ISpan): Attrs => ({ ...(span.attributes as Attrs) });

function llmSpan(spans: ISpan[]): ISpan {
    const found = spans.filter((s) => 'llm.vendor' in attrs(s));
    assert.ok(found.length, `no LLM span was exported: ${spans.map((s) => s.name).join(', ')}`);
    return found[0];
}

type Rule = (provider: Provider, scenario: Scenario, spans: ISpan[]) => void;

const RULES: Record<string, Rule> = {
    span_type: (p, s, spans) => assert.equal(attrs(llmSpan(spans))['span.type'], 'llm'),
    vendor: (p, s, spans) => assert.equal(attrs(llmSpan(spans))['llm.vendor'], VENDOR[p]),
    model: (p, s, spans) => {
        const a = attrs(llmSpan(spans));
        assert.equal(a['llm.model'], RAN_MODEL[p]);
        assert.equal(a['llm.request.model'], REQUESTED[p]);
    },
    agent_id: (p, s, spans) => assert.equal(attrs(llmSpan(spans))['agent.id'], AGENT_ID),
    usage: (p, s, spans) => {
        const a = attrs(llmSpan(spans));
        for (const key of ['llm.usage.prompt_tokens', 'llm.usage.completion_tokens', 'llm.usage.total_tokens']) {
            assert.ok(Number.isInteger(a[key]), key);
        }
    },
    total_tokens: (p, s, spans) => {
        const a = attrs(llmSpan(spans));
        const parts = ['prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens'];
        assert.equal(a['llm.usage.total_tokens'], parts.reduce((sum, k) => sum + Number(a[`llm.usage.${k}`] ?? 0), 0));
    },
    cache_tokens: (p, s, spans) => {
        const a = attrs(llmSpan(spans));
        assert.equal(a['llm.usage.prompt_tokens'], 20);
        assert.equal(a['llm.usage.cache_read_tokens'], 80);
        assert.equal(a['llm.usage.cache_write_tokens'], p === 'anthropic' ? 10 : undefined);
    },
    error: (p, s, spans) => {
        const span = llmSpan(spans);
        const a = attrs(span);
        assert.equal(span.status, SpanStatus.ERROR);
        assert.ok(a['error.type'], 'error.type');
        assert.ok(String(a['error.message']).includes(ERROR_MESSAGE), 'error.message');
    },
    denied: (p, s, spans) => {
        const span = llmSpan(spans);
        assert.equal(span.status, SpanStatus.ERROR);
        const billed = ['llm.usage.prompt_tokens', 'llm.usage.completion_tokens', 'llm.usage.total_tokens'];
        assert.deepEqual(billed.filter((k) => k in attrs(span)), []);
    },
    tool: (p, s, spans) => {
        const tools = spans.map(attrs).filter((a) => String(a['span.type']).toLowerCase() === 'tool');
        assert.ok(tools.length, 'no tool span');
        const tool = tools[0];
        assert.equal(tool['span.type'], 'tool');
        assert.equal(tool['agent.tool.name'], TOOL.name);
        assert.deepEqual(JSON.parse(String(tool['agent.tool.input'])), TOOL.args);
        assert.ok('agent.tool.output' in tool, 'agent.tool.output');
    },
    one_name_per_fact: (p, s, spans) => {
        assert.ok(spans.length, 'no span was exported');
        for (const span of spans) {
            const dupes = ['llm.response', 'llm.messages', 'cost_usd', 'input_tokens', 'output_tokens'].filter((k) => k in attrs(span));
            assert.deepEqual(dupes, []);
        }
    },
};

const ALL = new Set<Scenario>(SCENARIOS);
const APPLIES: Record<string, Set<Scenario>> = {
    span_type: ALL, vendor: ALL, agent_id: ALL, one_name_per_fact: ALL,
    model: SUCCESS, usage: SUCCESS, total_tokens: SUCCESS,
    cache_tokens: new Set(['cached']), error: new Set(['provider_error']), denied: new Set(['denied']),
    tool: new Set(['tool_call']),
};

function expectedFailure(rule: string, provider: Provider, scenario: Scenario): Gap | undefined {
    return SPEC.expected_failures.find((gap) =>
        gap.rule === rule
        && (gap.providers.includes('*') || gap.providers.includes(provider))
        && (gap.scenarios.includes('*') || gap.scenarios.includes(scenario)));
}

const spansByCase = new Map<string, Promise<ISpan[]>>();
function spansFor(provider: Provider, scenario: Scenario): Promise<ISpan[]> {
    const key = `${provider}/${scenario}`;
    if (!spansByCase.has(key)) {
        spansByCase.set(key, runScenario(provider, scenario));
    }
    return spansByCase.get(key) as Promise<ISpan[]>;
}

describe('Gateway-SDK parity spec', () => {
    describe.each(SCENARIOS.flatMap((s) => PROVIDERS.map((p) => [p, s] as const)))('%s %s', (provider, scenario) => {
        // Never an expected failure, so a broken scenario cannot pass as a known gap.
        it('runs and exports an LLM span', async () => {
            llmSpan(await spansFor(provider, scenario));
        });

        for (const [rule, scenarios] of Object.entries(APPLIES)) {
            if (!scenarios.has(scenario)) {
                continue;
            }
            const gap = expectedFailure(rule, provider, scenario);
            it(gap ? `${rule} (known gap ${gap.bug}, tracked by ${gap.story})` : rule, async () => {
                const spans = await spansFor(provider, scenario);
                if (!gap) {
                    RULES[rule](provider, scenario, spans);
                    return;
                }
                let failure: unknown;
                try {
                    RULES[rule](provider, scenario, spans);
                } catch (error) {
                    failure = error;
                }
                assert.ok(failure !== undefined, `${rule} now passes: remove its expected_failures entry`);
                assert.ok(failure instanceof AssertionError, `${rule} failed for another reason: ${String(failure)}`);
            });
        }
    });

    it('has a spec file that agrees with the checks', () => {
        assert.equal(SPEC.version.split('.').length, 3);
        assert.deepEqual(Object.keys(SPEC.rules).sort(), Object.keys(RULES).sort());
        for (const gap of SPEC.expected_failures) {
            assert.ok(gap.rule in RULES && gap.bug && gap.story, JSON.stringify(gap));
            assert.ok(gap.scenarios.every((s) => s === '*' || ALL.has(s as Scenario)), JSON.stringify(gap));
            assert.ok(gap.providers.every((p) => p === '*' || (PROVIDERS as readonly string[]).includes(p)), JSON.stringify(gap));
        }
    });
});

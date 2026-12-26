/**
 * A model call sent through the Traccia gateway has no SDK span, but the run's guardrail
 * summary is still built by the SDK from the run's spans. Such a call must count towards
 * the summary as the SDK's own span would have, so each test compares a direct call with
 * the same call through the gateway.
 */
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { patchOpenAI } from '../instrumentation/openai';
import { patchAnthropic } from '../instrumentation/anthropic';
import { setGatewayUrl } from '../instrumentation/gateway';
import { getTracer, setTracerProvider } from '../auto';
import { runWithSpanAsync } from '../context/context';
import { TracerProvider } from '../tracer/provider';
import { GuardrailDetectorProcessor } from '../processor/guardrail-detector';
import { ISpan, ISpanProcessor } from '../types';

jest.mock('../governance/pep', () => ({
    enforceLlmCall: jest.fn().mockResolvedValue(undefined),
    finishLlmCall: jest.fn().mockResolvedValue(undefined),
}));

const OPENAI_DIRECT = 'https://api.openai.com/v1';
const OPENAI_GATEWAY = 'https://gateway.traccia.ai/openai/v1';
const ANTHROPIC_DIRECT = 'https://api.anthropic.com';
const ANTHROPIC_GATEWAY = 'https://gateway.traccia.ai/anthropic';
const MESSAGES = [{ role: 'user' as const, content: 'Fixture prompt' }];

const chat = (content: string, finishReason: string) => ({
    id: 'chatcmpl-fixture', object: 'chat.completion', created: 0, model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content, refusal: null }, finish_reason: finishReason }],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
});
const chatStream = (finishReason: string): string =>
    'data: {"id":"c","object":"chat.completion.chunk","created":0,"model":"gpt-4o-mini",' +
    '"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","object":"chat.completion.chunk","created":0,"model":"gpt-4o-mini",' +
    `"choices":[{"index":0,"delta":{},"finish_reason":"${finishReason}"}]}\n\n` +
    'data: [DONE]\n\n';
const message = (text: string, stopReason: string) => ({
    id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
    content: text ? [{ type: 'text', text }] : [], stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 5 },
});
const messageStream = (stopReason: string): string =>
    [
        { type: 'message_start', message: { ...message('', 'end_turn'), stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ]
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join('');

interface Reply {
    status?: number;
    chat?: unknown;
    chatStream?: string;
    message?: unknown;
    messageStream?: string;
}

/** Fake provider fetch: answers every request with `reply`. */
function fakeFetch(reply: Reply = {}) {
    return async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (reply.status && reply.status !== 200) {
            return Response.json({ error: { message: 'fixture failure' } }, { status: reply.status });
        }
        const streamed = String(init?.body).includes('"stream":true');
        const sse = (body: string): Response =>
            new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        if (new URL(String(url)).pathname.endsWith('/chat/completions')) {
            return streamed ? sse(reply.chatStream ?? chatStream('stop')) : Response.json(reply.chat ?? chat('hi', 'stop'));
        }
        return streamed
            ? sse(reply.messageStream ?? messageStream('end_turn'))
            : Response.json(reply.message ?? message('hi', 'end_turn'));
    };
}

const openai = (gateway: boolean, reply?: Reply): OpenAI =>
    new OpenAI({ apiKey: 'test', baseURL: gateway ? OPENAI_GATEWAY : OPENAI_DIRECT, fetch: fakeFetch(reply), maxRetries: 0 });
const anthropic = (gateway: boolean, reply?: Reply): Anthropic =>
    new Anthropic({ apiKey: 'test', baseURL: gateway ? ANTHROPIC_GATEWAY : ANTHROPIC_DIRECT, fetch: fakeFetch(reply), maxRetries: 0 });

async function drain(stream: AsyncIterable<unknown>, stopAfter = Infinity): Promise<void> {
    let seen = 0;
    for await (const _ of stream) {
        if (++seen >= stopAfter) {
            break;
        }
    }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type Summary = Record<string, unknown> & { missing_categories: string[]; capabilities_observed: string[] };

describe("a gateway call in the run's guardrail summary", () => {
    let provider: TracerProvider;
    let guardrails: GuardrailDetectorProcessor;
    let ended: string[];

    beforeAll(() => {
        expect(patchOpenAI()).toBe(true);
        expect(patchAnthropic()).toBe(true);
    });

    beforeEach(() => {
        provider = new TracerProvider();
        guardrails = new GuardrailDetectorProcessor();
        ended = [];
        provider.addSpanProcessor(guardrails);
        provider.addSpanProcessor({
            onEnd: (span: ISpan) => void ended.push(span.name),
            shutdown: () => undefined,
            forceFlush: () => undefined,
        } as unknown as ISpanProcessor);
        setTracerProvider(provider);
        setGatewayUrl(undefined);
    });

    /** The guardrail summary of one agent run that makes `call`, without evidence ids. */
    async function summaryOf(call: () => Promise<unknown>): Promise<Summary> {
        const root = getTracer('test').startSpan('agent');
        await runWithSpanAsync(root, async () => {
            await call().catch(() => undefined);
            await flush();
        });
        root.end();
        const summary = JSON.parse(root.attributes['guardrail.summary'] as string) as Summary;
        summary.missing_categories = (summary.missing_categories as unknown as Array<{ category: string }>)
            .map((m) => m.category)
            .sort();
        return summary;
    }

    /** Summaries of the same call made directly and through the gateway. */
    async function directAndGateway(call: (gateway: boolean) => Promise<unknown>): Promise<[Summary, Summary]> {
        const direct = await summaryOf(() => call(false));
        ended = [];
        const throughGateway = await summaryOf(() => call(true));
        expect(ended.filter((name) => name.startsWith('llm.'))).toEqual([]);
        expect(guardrails.getTraceCount()).toBe(0);
        return [direct, throughGateway];
    }

    const openaiChat = (reply?: Reply) => (gateway: boolean) =>
        openai(gateway, reply).chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
    const openaiStream = (reply?: Reply, stopAfter?: number) => async (gateway: boolean) =>
        drain(
            await openai(gateway, reply).chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES, stream: true }),
            stopAfter,
        );
    const anthropicMessage = (reply?: Reply) => (gateway: boolean) =>
        anthropic(gateway, reply).messages.create({ model: 'claude-sonnet-4-5', max_tokens: 16, messages: MESSAGES });
    const anthropicStream = (reply?: Reply) => async (gateway: boolean) =>
        drain(
            await anthropic(gateway, reply).messages.create({
                model: 'claude-sonnet-4-5', max_tokens: 16, messages: MESSAGES, stream: true,
            }),
        );

    it.each([
        ['an OpenAI reply', openaiChat()],
        ['an OpenAI stream', openaiStream()],
        ['an OpenAI stream the caller stops early', openaiStream(undefined, 1)],
        ['a failed OpenAI call', openaiChat({ status: 500 })],
        ['an Anthropic reply', anthropicMessage()],
        ['an Anthropic stream', anthropicStream()],
        ['a failed Anthropic call', anthropicMessage({ status: 500 })],
    ])('counts %s as a direct call does', async (_name, call) => {
        const [direct, throughGateway] = await directAndGateway(call);
        expect(direct.capabilities_observed).toContain('calls_llm');
        expect(direct.missing_categories.length).toBeGreaterThan(0);
        expect(throughGateway).toEqual(direct);
    });

    it.each([
        ['an OpenAI content filter', openaiChat({ chat: chat('', 'content_filter') })],
        ['a streamed OpenAI content filter', openaiStream({ chatStream: chatStream('content_filter') })],
        ['an Anthropic content filter', anthropicMessage({ message: message('', 'content_filtered') })],
        ['a streamed Anthropic content filter', anthropicStream({ messageStream: messageStream('content_filtered') })],
    ])('detects %s as a direct call does', async (_name, call) => {
        const [direct, throughGateway] = await directAndGateway(call);
        expect(direct.detected_categories).toContain('moderation');
        expect(throughGateway).toEqual(direct);
    });

    it('counts a call read with withResponse() and keeps the response', async () => {
        const [direct, throughGateway] = await directAndGateway(async (gateway) => {
            const { data, response } = await openai(gateway)
                .chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES })
                .withResponse();
            expect(data.choices[0].message.content).toBe('hi');
            expect(response.status).toBe(200);
        });
        expect(throughGateway).toEqual(direct);
    });

    it('leaves the body of asResponse() to the caller and still counts the call', async () => {
        const [direct, throughGateway] = await directAndGateway(async (gateway) => {
            const response = await openai(gateway)
                .chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES })
                .asResponse();
            const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
            expect(body.choices[0].message.content).toBe('hi');
        });
        expect(direct.capabilities_observed).toContain('calls_llm');
        expect(throughGateway).toEqual(direct);
    });

    it('keeps chat.completions.parse() working', async () => {
        const [direct, throughGateway] = await directAndGateway(async (gateway) => {
            const parsed = await openai(gateway).chat.completions.parse({ model: 'gpt-4o-mini', messages: MESSAGES });
            expect(parsed.choices[0].message.content).toBe('hi');
            expect(parsed._request_id === undefined || typeof parsed._request_id === 'string').toBe(true);
        });
        expect(throughGateway).toEqual(direct);
    });

    it('counts a call made in a nested span towards the run', async () => {
        const [direct, throughGateway] = await directAndGateway(async (gateway) => {
            const step = getTracer('test').startSpan('step');
            await runWithSpanAsync(step, () => openaiChat()(gateway));
            step.end();
        });
        expect(throughGateway).toEqual(direct);
    });

    it('leaves no guardrail state for a call outside any run', async () => {
        const result = await openaiChat()(true);
        expect(result.choices[0].message.content).toBe('hi');
        await flush();
        expect(guardrails.getTraceCount()).toBe(0);
        expect(ended).toEqual([]);
    });

    it('sends the call when a guardrail processor fails', async () => {
        jest.spyOn(guardrails, 'observeModelCall' as never).mockImplementation((() => {
            throw new Error('fixture processor failure');
        }) as never);
        const root = getTracer('test').startSpan('agent');
        const result = await runWithSpanAsync(root, () => openaiChat()(true));
        root.end();
        expect(result.choices[0].message.content).toBe('hi');
    });

    it('sends the call when its attributes cannot be read', async () => {
        // String() throws on an object without a prototype; the provider still sends it as {}.
        const text = Object.create(null) as string;
        const root = getTracer('test').startSpan('agent');
        const result = await runWithSpanAsync(root, () =>
            anthropic(true).messages.create({
                model: 'claude-sonnet-4-5',
                max_tokens: 16,
                messages: [{ role: 'user', content: [{ type: 'text', text }] }],
            }),
        );
        root.end();
        expect(result.content[0]).toMatchObject({ type: 'text', text: 'hi' });
    });
});

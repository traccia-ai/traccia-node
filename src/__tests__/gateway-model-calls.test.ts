/**
 * Model calls sent through the Traccia gateway are recorded and checked once, by the gateway.
 *
 * The SDK sends such a call unchanged except for trace context: no SDK span, no SDK
 * policy check, and a `traceparent` and `baggage` so the gateway's span joins the
 * caller's trace with the run's session, user and environment.
 */
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { patchOpenAI, patchOpenAIResponses } from '../instrumentation/openai';
import { patchAnthropic } from '../instrumentation/anthropic';
import { GATEWAY_URL_ENV, isGatewayCall, setGatewayUrl } from '../instrumentation/gateway';
import { getTracer } from '../auto';
import { enforceLlmCall, finishLlmCall } from '../governance/pep';
import { setDebug, setEnv, setSessionId, setUserId } from '../config/runtime-config';
import { runWithSpanAsync } from '../context/context';
import { ISpan } from '../types';

jest.mock('../auto', () => ({
    getTracer: jest.fn(),
}));

jest.mock('../governance/pep', () => ({
    enforceLlmCall: jest.fn().mockResolvedValue(undefined),
    finishLlmCall: jest.fn().mockResolvedValue(undefined),
}));

const GATEWAY_OPENAI = 'https://gateway.traccia.ai/openai/v1';
const GATEWAY_ANTHROPIC = 'https://gateway.traccia.ai/anthropic';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const MESSAGES = [{ role: 'user' as const, content: 'Fixture prompt' }];

const CHAT = {
    id: 'chatcmpl-fixture', object: 'chat.completion', created: 0, model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
};
const RESPONSE = {
    id: 'resp-fixture', object: 'response', created_at: 0, model: 'gpt-4o-mini', status: 'completed',
    output: [{
        type: 'message', id: 'msg-fixture', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'hi', annotations: [] }],
    }],
    parallel_tool_calls: true, tool_choice: 'auto', tools: [],
    usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
};
const MESSAGE = {
    id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 5 },
};
const CHAT_STREAM =
    'data: {"id":"c","object":"chat.completion.chunk","created":0,"model":"gpt-4o-mini",' +
    '"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"id":"c","object":"chat.completion.chunk","created":0,"model":"gpt-4o-mini",' +
    '"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n';

/** Fake fetch that answers like the provider and keeps the headers of every request. */
function recorder() {
    const sent: Headers[] = [];
    const fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers));
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/chat/completions')) {
            if (String(init?.body).includes('"stream":true')) {
                return new Response(CHAT_STREAM, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            return Response.json(CHAT);
        }
        if (path.endsWith('/responses')) {
            return Response.json(RESPONSE);
        }
        expect(path.endsWith('/v1/messages')).toBe(true);
        return Response.json(MESSAGE);
    });
    return {
        fetch,
        get headers(): Headers {
            expect(sent).toHaveLength(1);
            return sent[0];
        },
    };
}

function baggage(headers: Headers): Record<string, string> {
    const out: Record<string, string> = {};
    for (const member of (headers.get('baggage') ?? '').split(',')) {
        const [key, ...rest] = member.trim().split('=');
        if (key && !(key in out)) {
            out[key] = decodeURIComponent(rest.join('='));
        }
    }
    return out;
}

const parent = {
    context: { traceId: TRACE_ID, spanId: PARENT_SPAN_ID, traceFlags: 1 },
} as unknown as ISpan;

const inParent = <T>(fn: () => Promise<T>): Promise<T> => runWithSpanAsync(parent, fn);

describe('model calls through the Traccia gateway', () => {
    let spanNames: string[];

    beforeAll(() => {
        expect(patchOpenAI()).toBe(true);
        expect(patchOpenAIResponses()).toBe(true);
        expect(patchAnthropic()).toBe(true);
    });

    beforeEach(() => {
        jest.clearAllMocks();
        spanNames = [];
        const span = {
            attributes: {},
            setAttribute: jest.fn(),
            end: jest.fn(),
            recordException: jest.fn(),
        } as unknown as ISpan;
        (getTracer as jest.Mock).mockReturnValue({
            startSpan: jest.fn((name: string) => {
                spanNames.push(name);
                return span;
            }),
        });
        delete process.env[GATEWAY_URL_ENV];
        setGatewayUrl(undefined);
        setSessionId(undefined);
        setUserId(undefined);
        setEnv(undefined);
    });

    afterAll(() => {
        delete process.env[GATEWAY_URL_ENV];
        setGatewayUrl(undefined);
    });

    const expectLeftToTheGateway = (headers: Headers): void => {
        expect(spanNames).toEqual([]);
        expect(enforceLlmCall).not.toHaveBeenCalled();
        expect(finishLlmCall).not.toHaveBeenCalled();
        expect(headers.get('traceparent')).toBe(`00-${TRACE_ID}-${PARENT_SPAN_ID}-01`);
    };

    it('leaves an OpenAI chat call to the gateway, with trace context and baggage', async () => {
        setSessionId('session-1');
        setUserId('józef');
        setEnv('staging');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const result = await inParent(() => client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }));
        expect(result.choices[0].message.content).toBe('hi');
        expectLeftToTheGateway(rec.headers);
        expect(baggage(rec.headers)).toEqual({
            traccia_session_id: 'session-1',
            traccia_user_id: 'józef',
            traccia_environment: 'staging',
        });
    });

    it('leaves a streamed OpenAI chat call to the gateway', async () => {
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        let text = '';
        await inParent(async () => {
            const stream = await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES, stream: true });
            for await (const chunk of stream) {
                text += chunk.choices[0]?.delta?.content ?? '';
            }
        });
        expect(text).toBe('hi');
        expectLeftToTheGateway(rec.headers);
    });

    it('keeps the provider promise helpers on a gateway call', async () => {
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const { data, response } = await inParent(() =>
            client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }).withResponse()
        );
        expect(data.choices[0].message.content).toBe('hi');
        expect(response.status).toBe(200);
        expectLeftToTheGateway(rec.headers);
    });

    it('leaves an Anthropic call to the gateway', async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new Anthropic({ apiKey: 'test', baseURL: GATEWAY_ANTHROPIC, fetch: rec.fetch });
        const result = await inParent(() =>
            client.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 16, messages: MESSAGES })
        );
        expect(result.content[0]).toMatchObject({ type: 'text', text: 'hi' });
        expectLeftToTheGateway(rec.headers);
        expect(baggage(rec.headers)).toEqual({ traccia_session_id: 'session-1' });
    });

    it.each([
        'https://api.openai.com/v1',
        'https://gateway.traccia.ai.example.com/v1',
        'https://example.com/gateway.traccia.ai/v1',
        'http://gateway.traccia.ai/openai/v1',
        'https://gateway.traccia.ai:8443/openai/v1',
    ])('keeps the SDK span and check for a call to %s', async (baseURL) => {
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL, fetch: rec.fetch });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(spanNames).toEqual(['llm.openai.chat.completions']);
        expect(enforceLlmCall).toHaveBeenCalledTimes(1);
        expect(rec.headers.get('baggage')).toBeNull();
    });

    it('keeps the SDK span and check for Anthropic on its own API', async () => {
        const rec = recorder();
        const client = new Anthropic({ apiKey: 'test', baseURL: 'https://api.anthropic.com', fetch: rec.fetch });
        await client.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 16, messages: MESSAGES });
        expect(spanNames).toEqual(['llm.anthropic.messages']);
        expect(enforceLlmCall).toHaveBeenCalledTimes(1);
    });

    it('keeps the SDK span and check for Responses on the gateway URL (the gateway proxies chat only)', async () => {
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        await client.responses.create({ model: 'gpt-4o-mini', input: 'Fixture prompt' });
        expect(spanNames).toEqual(['llm.openai.responses']);
        expect(enforceLlmCall).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['http://localhost:8080', 'http://localhost:8080/openai/v1', true],
        ['http://localhost:8080/', 'http://LOCALHOST:8080/v1', true],
        ['https://llm.internal.example/traccia', 'https://llm.internal.example/traccia/openai/v1', true],
        ['https://llm.internal.example/traccia', 'https://llm.internal.example/traccia-other/v1', false],
        ['https://llm.internal.example/traccia', 'https://llm.internal.example/v1', false],
        ['http://localhost:8080', 'http://localhost:8081/v1', false],
        ['not a url', 'http://localhost:8080/v1', false],
    ])('matches a configured gateway %s against %s by origin and path', async (configured, baseURL, bypassed) => {
        process.env[GATEWAY_URL_ENV] = configured;
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL, fetch: rec.fetch });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(enforceLlmCall).toHaveBeenCalledTimes(bypassed ? 0 : 1);
        expect(spanNames).toHaveLength(bypassed ? 0 : 1);
    });

    it('takes the init option over the environment', async () => {
        process.env[GATEWAY_URL_ENV] = 'http://elsewhere.example';
        setGatewayUrl('http://localhost:8080');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: 'http://localhost:8080/v1', fetch: rec.fetch });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(enforceLlmCall).not.toHaveBeenCalled();
    });

    it("keeps the caller's baggage and headers and does not change the caller's options", async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const options = { headers: { Baggage: 'team=search,traccia_user_id=from-caller', 'X-Custom': '1' } };
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, options);
        expect(options).toEqual({ headers: { Baggage: 'team=search,traccia_user_id=from-caller', 'X-Custom': '1' } });
        expect(rec.headers.get('x-custom')).toBe('1');
        expect(baggage(rec.headers)).toEqual({
            team: 'search',
            traccia_user_id: 'from-caller',
            traccia_session_id: 'session-1',
        });
    });

    it('accepts headers given as a Headers object', async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const headers = new Headers({ baggage: 'team=search', 'x-custom': '1' });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, { headers });
        expect(rec.headers.get('x-custom')).toBe('1');
        expect(baggage(rec.headers)).toEqual({ team: 'search', traccia_session_id: 'session-1' });
        expect(headers.get('baggage')).toBe('team=search');
    });

    it('keeps headers given as a Map or as repeated [name, value] pairs', async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const headers = new Map([['x-custom', '1'], ['baggage', 'team=search']]);
        await client.chat.completions.create(
            { model: 'gpt-4o-mini', messages: MESSAGES },
            { headers: headers as unknown as Record<string, string> }
        );
        expect(rec.headers.get('x-custom')).toBe('1');
        expect(baggage(rec.headers)).toEqual({ team: 'search', traccia_session_id: 'session-1' });

        const rec2 = recorder();
        const client2 = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec2.fetch });
        const pairs = [['x-multi', 'a'], ['x-multi', 'b']] as unknown as Record<string, string>;
        await client2.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, { headers: pairs });
        expect(rec2.headers.get('x-multi')).toBe('a, b');
    });

    it('keeps baggage given as several values', async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const headers = { baggage: ['team=a', 'tier=b'] } as unknown as Record<string, string>;
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, { headers });
        expect(baggage(rec.headers)).toEqual({ team: 'a', tier: 'b', traccia_session_id: 'session-1' });
    });

    it("keeps the client's default baggage when the call passes baggage: undefined", async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({
            apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch, defaultHeaders: { baggage: 'team=search' },
        });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, { headers: { baggage: undefined } });
        expect(baggage(rec.headers)).toEqual({ team: 'search', traccia_session_id: 'session-1' });
    });

    it("lets a traceparent in the client's default headers win", async () => {
        const theirs = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        const rec = recorder();
        const client = new OpenAI({
            apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch, defaultHeaders: { traceparent: theirs },
        });
        await inParent(() => client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }));
        expect(rec.headers.get('traceparent')).toBe(theirs);
    });

    it('leaves out a value that cannot be encoded and still sends the call', async () => {
        setSessionId('session-1');
        setUserId('\ud800');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        const result = await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(result.choices[0].message.content).toBe('hi');
        expect(baggage(rec.headers)).toEqual({ traccia_session_id: 'session-1' });
    });

    it("keeps baggage set in the client's default headers", async () => {
        setSessionId('session-1');
        const rec = recorder();
        const client = new OpenAI({
            apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch, defaultHeaders: { baggage: 'team=search' },
        });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(baggage(rec.headers)).toEqual({ team: 'search', traccia_session_id: 'session-1' });
    });

    it('lets a traceparent the caller sends win', async () => {
        const theirs = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        await inParent(() =>
            client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES }, { headers: { TraceParent: theirs } })
        );
        expect(rec.headers.get('traceparent')).toBe(theirs);
    });

    it('sends baggage but no traceparent without an active span', async () => {
        setEnv('prod');
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(enforceLlmCall).not.toHaveBeenCalled();
        expect(rec.headers.get('traceparent')).toBeNull();
        expect(baggage(rec.headers)).toEqual({ traccia_environment: 'prod' });
    });

    it('adds no baggage header without context', async () => {
        const rec = recorder();
        const client = new OpenAI({ apiKey: 'test', baseURL: GATEWAY_OPENAI, fetch: rec.fetch });
        await client.chat.completions.create({ model: 'gpt-4o-mini', messages: MESSAGES });
        expect(rec.headers.get('baggage')).toBeNull();
    });

    it('logs the handoff once, at debug, when debug is on', () => {
        const debug = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
        setDebug(true);
        try {
            jest.isolateModules(() => {
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const fresh = require('../instrumentation/gateway') as typeof import('../instrumentation/gateway');
                const client = new OpenAI({ apiKey: 'test-secret', baseURL: GATEWAY_OPENAI });
                fresh.gatewayArgs(client.chat.completions, [{}]);
                fresh.gatewayArgs(client.chat.completions, [{}]);
            });
            expect(debug).toHaveBeenCalledTimes(1);
            expect(String(debug.mock.calls[0][0])).not.toContain('test-secret');
        } finally {
            setDebug(false);
            debug.mockRestore();
        }
    });

    it('treats a resource without a readable base URL as not the gateway', () => {
        const broken = {
            get _client(): unknown {
                throw new Error('no client');
            },
        };
        expect(isGatewayCall({})).toBe(false);
        expect(isGatewayCall(undefined)).toBe(false);
        expect(isGatewayCall(broken)).toBe(false);
    });
});

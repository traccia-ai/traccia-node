import { getTracer, getTracerProvider, setTracerProvider } from '../auto';
import { detectHeuristic } from '../guardrails/detectors';
import { expressMiddleware } from '../instrumentation/express';
import { createTracedFetch } from '../instrumentation/fetch';
import { GuardrailDetectorProcessor } from '../processor/guardrail-detector';
import { TracerProvider } from '../tracer/provider';
import { ISpan } from '../types';

describe('guardrail summary for HTTP spans', () => {
    const originalFetch = globalThis.fetch;
    const originalProvider = getTracerProvider();
    let ended: ISpan[];

    beforeEach(() => {
        ended = [];
        const provider = new TracerProvider();
        provider.addSpanProcessor(new GuardrailDetectorProcessor());
        provider.addSpanProcessor({
            onEnd: (span: ISpan) => void ended.push(span),
            shutdown: () => undefined,
            forceFlush: () => undefined,
        });
        setTracerProvider(provider);
        globalThis.fetch = jest.fn().mockResolvedValue({ status: 200, statusText: 'OK' });
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        setTracerProvider(originalProvider);
    });

    const summaryOf = (span: ISpan) =>
        JSON.parse(String(span.attributes['guardrail.summary'])) as {
            capabilities_observed: string[];
            missing_categories: { category: string }[];
        };

    it('does not count a fetch as tool use', async () => {
        await createTracedFetch()('https://example.com/data');
        expect(ended).toHaveLength(1);
        expect(ended[0].attributes['span.type']).toBe('TOOL');
        expect(summaryOf(ended[0]).capabilities_observed).toEqual([]);
        expect(summaryOf(ended[0]).missing_categories).toEqual([]);
    });

    it('does not count an Express request as tool use', () => {
        const listeners: Record<string, () => void> = {};
        const req = { method: 'GET', url: '/chat', path: '/chat', headers: {} };
        const res = { statusCode: 200, on: (event: string, fn: () => void) => void (listeners[event] = fn) };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expressMiddleware()(req as any, res as any, () => undefined);
        listeners.finish();
        expect(ended).toHaveLength(1);
        expect(ended[0].attributes['span.type']).toBe('TOOL');
        expect(summaryOf(ended[0]).capabilities_observed).toEqual([]);
    });

    it('still counts a tool that makes a fetch', async () => {
        await getTracer('app').startActiveSpan('search', async (span: ISpan) => {
            span.setAttribute('span.type', 'TOOL');
            await createTracedFetch()('https://example.com/data');
            span.end();
        });
        expect(ended).toHaveLength(2);
        const summary = summaryOf(ended[1]);
        expect(summary.capabilities_observed).toContain('uses_tools');
        expect(summary.missing_categories.map((m) => m.category)).toEqual(['tool_permission']);
    });

    it('does not read a refused HTTP request as a tool denial', () => {
        const error = { 'span.type': 'TOOL', 'error.type': 'Error', 'error.message': '403 Forbidden' };
        expect(detectHeuristic({ ...error, 'http.method': 'GET' })).toEqual([]);
        expect(detectHeuristic(error)).toHaveLength(1);
    });
});

import { GuardrailDetectorProcessor } from '../processor/guardrail-detector';
import { BatchSpanProcessor } from '../processor/batch-processor';
import { TracerProvider } from '../tracer/provider';
import { REDACTION_APPLIED } from '../redaction';
import { ISpan, ISpanExporter } from '../types';

describe('Guardrail aggregation on trace roots (TRC-295)', () => {
  it('retains child aggregation until root ends and exports summary on root only', () => {
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const traceId = 'trc-295-trace';

    const childSpan: any = {
      attributes: {
        'llm.model': 'gpt-4o',
        'llm.finish_reason': 'content_filter',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'child-span-456',
        traceState: undefined,
      },
      parentSpanId: 'root-span-123',
    };

    const rootSpan: any = {
      attributes: {
        'agent.name': 'support-agent',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'root-span-123',
        traceState: undefined,
      },
      parentSpanId: undefined,
    };

    processor.onEnd(childSpan);

    expect(childSpan.attributes['guardrail.summary']).toBeUndefined();
    expect(childSpan.attributes['guardrail.summary.detected_categories']).toBeUndefined();
    expect(childSpan.attributes['guardrail.finding.count']).toBe(1);
    expect(childSpan.attributes['guardrail.findings']).toBeDefined();
    const childFindings = JSON.parse(childSpan.attributes['guardrail.findings']);
    expect(childFindings).toHaveLength(1);
    expect(childFindings[0].category).toBe('moderation');
    expect(childFindings[0].status).toBe('triggered');

    processor.onEnd(rootSpan);

    expect(rootSpan.attributes['guardrail.summary']).toBeDefined();
    const rootSummary = JSON.parse(rootSpan.attributes['guardrail.summary']);
    expect(rootSummary.detected_categories).toContain('moderation');
    expect(rootSummary.triggered_categories).toContain('moderation');
    expect(rootSpan.attributes['guardrail.summary.detected_categories']).toContain('moderation');

    expect(rootSpan.attributes['guardrail.finding.count']).toBe(1);
    expect(rootSpan.attributes['guardrail.findings']).toBeDefined();
    const rootFindings = JSON.parse(rootSpan.attributes['guardrail.findings']);
    expect(rootFindings).toHaveLength(1);
    expect(rootFindings[0].category).toBe('moderation');
  });

  it('keeps late findings on the child when root is flushed to exporter before child finishes', async () => {
    const exportedSnapshots: Array<{ name: string; spanId: string; attributes: Record<string, unknown> }> = [];
    const exporter: ISpanExporter = {
      export: async (spans: ISpan[]) => {
        for (const s of spans) {
          exportedSnapshots.push({
            name: s.name,
            spanId: s.context.spanId,
            attributes: JSON.parse(JSON.stringify(s.attributes)),
          });
        }
        return true;
      },
      shutdown: async () => {},
    };

    const provider = new TracerProvider();
    const detector = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const batchProcessor = new BatchSpanProcessor({ exporter, scheduleDelayMs: 60000 });
    provider.addSpanProcessor(detector);
    provider.addSpanProcessor(batchProcessor);

    try {
      const tracer = provider.getTracer('late-export-test');
      const rootSpan = tracer.startSpan('root-agent');
      const lateChildSpan = tracer.startSpan('late-llm-call', { parent: rootSpan });

      // Root ends and is flushed/exported before the late child finishes
      rootSpan.end();
      await provider.forceFlush();

      expect(exportedSnapshots).toHaveLength(1);
      expect(exportedSnapshots[0].spanId).toBe(rootSpan.context.spanId);
      const exportedRootSummary = JSON.parse(exportedSnapshots[0].attributes['guardrail.summary'] as string);
      expect(exportedRootSummary.detected_categories).not.toContain('moderation');
      expect(detector.getTraceCount()).toBe(0);

      // Late child finishes after root was already exported
      lateChildSpan.setAttribute('llm.model', 'gpt-4o');
      lateChildSpan.setAttribute('llm.finish_reason', 'content_filter');
      lateChildSpan.end();
      await provider.forceFlush();

      expect(exportedSnapshots).toHaveLength(2);
      const exportedChild = exportedSnapshots[1];
      expect(exportedChild.spanId).toBe(lateChildSpan.context.spanId);
      expect(exportedChild.attributes['guardrail.summary']).toBeUndefined();
      expect(exportedChild.attributes['guardrail.finding.count']).toBe(1);
      const childFindings = JSON.parse(exportedChild.attributes['guardrail.findings'] as string);
      expect(childFindings).toHaveLength(1);
      expect(childFindings[0].category).toBe('moderation');
      expect(childFindings[0].status).toBe('triggered');
      expect(detector.getTraceCount()).toBe(0);
    } finally {
      await provider.shutdown();
    }
  });

  it('aggregates findings from multiple children without tracestate', () => {
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const traceId = 'trace-multi-children';

    const child1: any = {
      attributes: {
        'llm.model': 'gpt-4o',
        'llm.finish_reason': 'content_filter',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: { traceId, spanId: 'c1' },
      parentSpanId: 'root-multi',
    };

    const child2: any = {
      attributes: {
        'agent.span.type': 'guardrail',
        'guardrail.category': 'input_validation',
        'agent.guardrail.name': 'input_checker',
        'agent.guardrail.triggered': false,
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: { traceId, spanId: 'c2' },
      parentSpanId: 'root-multi',
    };

    const root: any = {
      attributes: {},
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: { traceId, spanId: 'root-multi' },
      parentSpanId: undefined,
    };

    processor.onEnd(child1);
    processor.onEnd(child2);
    processor.onEnd(root);

    expect(child1.attributes['guardrail.summary']).toBeUndefined();
    expect(child2.attributes['guardrail.summary']).toBeUndefined();

    const rootSummary = JSON.parse(root.attributes['guardrail.summary']);
    expect(rootSummary.detected_categories).toContain('moderation');
    expect(rootSummary.detected_categories).toContain('input_validation');
    expect(root.attributes['guardrail.finding.count']).toBe(2);
  });

  it('does not reinsert raw PII into an already-redacted root when late child arrives', () => {
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const traceId = 'trace-late-child-pii';

    const rootSpan: any = {
      attributes: {
        'agent.name': 'root-agent',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'root-pii-1',
      },
      parentSpanId: undefined,
    };

    processor.onEnd(rootSpan);

    // Simulate redaction processor running on rootSpan
    rootSpan.attributes[REDACTION_APPLIED] = true;
    rootSpan.attributes['guardrail.summary'] = JSON.stringify({
      detected_categories: [],
      triggered_categories: [],
      missing_categories: [],
    });

    const lateChildSpan: any = {
      attributes: {
        'agent.span.type': 'guardrail',
        'guardrail.category': 'input_validation',
        'guardrail.name': 'check_user_john.doe@example.com',
        'guardrail.triggered': true,
        'llm.model': 'gpt-4o',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'child-pii-late',
      },
      parentSpanId: 'root-pii-1',
    };

    processor.onEnd(lateChildSpan);

    // Root summary remains finalized and free of late child raw PII
    expect(JSON.stringify(rootSpan.attributes)).not.toContain('john.doe@example.com');
    expect(rootSpan.attributes[REDACTION_APPLIED]).toBe(true);
    // Late child retains its own findings
    expect(lateChildSpan.attributes['guardrail.finding.count']).toBeGreaterThan(0);
    expect(lateChildSpan.attributes['guardrail.findings']).toBeDefined();
    expect(processor.getTraceCount()).toBe(0);
  });

  it('aggregates guardrails onto local root spans with remote parents', () => {
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const traceId = 'trace-remote-parent';

    const localRootSpan: any = {
      attributes: {
        'service.name': 'order-service',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'local-root-span',
        isRemote: false,
      },
      parentSpanId: 'remote-parent-span-999',
      isRemoteParent: true,
      parentSpanContext: {
        traceId,
        spanId: 'remote-parent-span-999',
        isRemote: true,
      },
    };

    const childSpan: any = {
      attributes: {
        'llm.model': 'gpt-4o',
        'llm.finish_reason': 'content_filter',
      },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: {
        traceId,
        spanId: 'local-child-span',
      },
      parentSpanId: 'local-root-span',
    };

    processor.onEnd(childSpan);
    processor.onEnd(localRootSpan);

    expect(childSpan.attributes['guardrail.summary']).toBeUndefined();
    expect(localRootSpan.attributes['guardrail.summary']).toBeDefined();
    const summary = JSON.parse(localRootSpan.attributes['guardrail.summary']);
    expect(summary.detected_categories).toContain('moderation');
    expect(localRootSpan.attributes['guardrail.summary.detected_categories']).toContain('moderation');
    expect(localRootSpan.attributes['guardrail.finding.count']).toBe(1);
  });

  it('correctly aggregates guardrail summaries when using Tracer with remote parentContext', () => {
    const provider = new TracerProvider();
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    provider.addSpanProcessor(processor);

    const tracer = provider.getTracer('test-remote');
    const remoteContext = {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: 1,
      isRemote: true,
    };

    const rootSpan = tracer.startSpan('entrypoint', { parentContext: remoteContext });
    expect(rootSpan.isRemoteParent).toBe(true);
    expect(rootSpan.parentSpanId).toBe('00f067aa0ba902b7');

    const childSpan = tracer.startSpan('llm-call', { parent: rootSpan });
    childSpan.setAttribute('llm.model', 'gpt-4o');
    childSpan.setAttribute('llm.finish_reason', 'content_filter');

    childSpan.end();
    rootSpan.end();

    expect(childSpan.attributes['guardrail.summary']).toBeUndefined();
    expect(rootSpan.attributes['guardrail.summary']).toBeDefined();
    const summary = JSON.parse(rootSpan.attributes['guardrail.summary'] as string);
    expect(summary.detected_categories).toContain('moderation');
    expect(processor.getTraceCount()).toBe(0);
  });

  it('clears completed entries on finalization and enforces size and TTL eviction limits', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      const processor = new GuardrailDetectorProcessor({
        heuristicsEnabled: true,
        maxTraces: 2,
        traceTtlMs: 1000,
      });

      const makeChild = (traceId: string, spanId: string, localRootSpanId: string): any => ({
        attributes: { 'llm.model': 'gpt-4o' },
        setAttribute(key: string, value: any) {
          this.attributes[key] = value;
        },
        context: { traceId, spanId },
        parentSpanId: localRootSpanId,
        localRootSpanId,
      });

      const makeRoot = (traceId: string, spanId: string): any => ({
        attributes: {},
        setAttribute(key: string, value: any) {
          this.attributes[key] = value;
        },
        context: { traceId, spanId },
        parentSpanId: undefined,
        isLocalRoot: true,
        localRootSpanId: spanId,
      });

      // Completed trace is cleared immediately on finalization
      processor.onEnd(makeChild('t-complete', 'c1', 'r1'));
      expect(processor.getTraceCount()).toBe(1);
      processor.onEnd(makeRoot('t-complete', 'r1'));
      expect(processor.getTraceCount()).toBe(0);
      expect(processor.getFinalizedCount()).toBe(1);

      // Incomplete traces are capped by maxTraces (size limit)
      processor.onEnd(makeChild('t-open-1', 'c1', 'r-open-1'));
      processor.onEnd(makeChild('t-open-2', 'c2', 'r-open-2'));
      expect(processor.getTraceCount()).toBe(2);
      processor.onEnd(makeChild('t-open-3', 'c3', 'r-open-3'));
      expect(processor.getTraceCount()).toBe(2);

      // Incomplete and finalized entries expire after traceTtlMs (time limit)
      jest.advanceTimersByTime(1500);
      expect(processor.getTraceCount()).toBe(0);
      expect(processor.getFinalizedCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keys aggregation by trace ID and local request root ID so concurrent requests never mix findings', () => {
    const provider = new TracerProvider();
    const processor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    provider.addSpanProcessor(processor);

    const tracer = provider.getTracer('concurrent-local-root');
    const sharedTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const remoteContext = {
      traceId: sharedTraceId,
      spanId: '00f067aa0ba902b7',
      traceFlags: 1,
      isRemote: true,
    };

    const rootA = tracer.startSpan('request-A', { parentContext: remoteContext });
    const rootB = tracer.startSpan('request-B', { parentContext: remoteContext });

    expect(rootA.localRootSpanId).toBe(rootA.context.spanId);
    expect(rootB.localRootSpanId).toBe(rootB.context.spanId);
    expect(rootA.localRootSpanId).not.toBe(rootB.localRootSpanId);

    const childA = tracer.startSpan('child-A', {
      parent: rootA,
      attributes: {
        'span.type': 'guardrail',
        'guardrail.name': 'moderation_check',
        'guardrail.category': 'moderation',
        'guardrail.triggered': true,
      },
    });
    expect(childA.localRootSpanId).toBe(rootA.context.spanId);
    childA.end();

    // Request B ends without any guardrail findings and must not inherit Request A's findings
    rootB.end();
    expect(rootB.attributes['guardrail.findings']).toBeUndefined();
    expect(rootB.attributes['guardrail.finding.count']).toBeUndefined();
    const summaryB = JSON.parse(rootB.attributes['guardrail.summary'] as string);
    expect(summaryB.detected_categories).not.toContain('moderation');

    // Request A ends and receives only its own findings
    rootA.end();
    expect(rootA.attributes['guardrail.finding.count']).toBe(1);
    const summaryA = JSON.parse(rootA.attributes['guardrail.summary'] as string);
    expect(summaryA.detected_categories).toContain('moderation');
    expect(processor.getTraceCount()).toBe(0);
  });

  it('caps retained child spans and findings within a single long-running trace', () => {
    const processor = new GuardrailDetectorProcessor({
      heuristicsEnabled: true,
      maxSpansPerTrace: 10,
      maxFindingsPerTrace: 8,
    });
    const traceId = 'trc-295-long-single-trace';

    for (let i = 0; i < 100; i++) {
      const childSpan: any = {
        attributes: {
          'llm.model': 'gpt-4o',
          'llm.finish_reason': 'content_filter',
        },
        setAttribute(key: string, value: any) {
          this.attributes[key] = value;
        },
        context: { traceId, spanId: `child-${i}` },
        parentSpanId: 'root-long',
      };
      processor.onEnd(childSpan);
    }

    expect(processor.getTraceCount()).toBe(1);
    expect(processor.getRetainedCounts(traceId)).toEqual({ spans: 10, findings: 8 });

    const rootSpan: any = {
      attributes: { 'agent.name': 'long-trace-agent' },
      setAttribute(key: string, value: any) {
        this.attributes[key] = value;
      },
      context: { traceId, spanId: 'root-long' },
      parentSpanId: undefined,
    };
    processor.onEnd(rootSpan);

    expect(processor.getTraceCount()).toBe(0);
    expect(rootSpan.attributes['guardrail.finding.count']).toBe(8);
    const summary = JSON.parse(rootSpan.attributes['guardrail.summary'] as string);
    expect(summary.detected_categories).toContain('moderation');
    expect(summary.limitations).toContain('Per-trace retention cap reached; summary reflects bounded trace data.');

    // Also verify default processor bounds a single trace with 1,000+ children
    const defaultProcessor = new GuardrailDetectorProcessor({ heuristicsEnabled: true });
    const hugeTraceId = 'trc-295-default-capped-trace';
    for (let i = 0; i < 1200; i++) {
      defaultProcessor.onEnd({
        attributes: { 'llm.model': 'gpt-4o', 'llm.finish_reason': 'content_filter' },
        setAttribute(key: string, value: any) {
          this.attributes[key] = value;
        },
        context: { traceId: hugeTraceId, spanId: `huge-child-${i}` },
        parentSpanId: 'huge-root',
      } as any);
    }

    const retained = defaultProcessor.getRetainedCounts(hugeTraceId);
    expect(retained.spans).toBe(500);
    expect(retained.findings).toBe(500);
    defaultProcessor.shutdown();
  });
});

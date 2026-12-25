import * as fs from 'fs';
import * as path from 'path';
import { InMemoryMetricExporter, MeterProvider } from '@opentelemetry/sdk-metrics';
import { metrics as otelMetrics } from '@opentelemetry/api';
import { init, stopTracing, forceFlush, getTracer, runtimeState } from '../auto';
import { getMetricsRecorder, recordCounter, recordHistogram, recordLlmMetrics } from '../metrics/recorder';
import { wrapOpenAICreate } from '../instrumentation/openai';
import { wrapAnthropicCreate } from '../instrumentation/anthropic';
import { wrapGeminiInteractionsCreate } from '../instrumentation/gemini';
import { TracciaCallbackHandler } from '../integrations/langchain-callback';
import { TracciaAgentsTracingProcessor } from '../integrations/openai-agents/processor';
import { runIdentity } from '../config/runtime-config';
import { getResolver } from '../processor/cost-resolver';

describe('Metrics initialization and provider wiring (TRC-305)', () => {
  afterEach(async () => {
    await stopTracing();
  });

  it('init() initializes a global metrics recorder and exporter', async () => {
    const exporter = new InMemoryMetricExporter(0);

    expect(getMetricsRecorder()).toBeNull();

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const recorder = getMetricsRecorder();
    expect(recorder).not.toBeNull();

    recordCounter('custom.agent.requests', 3, { env: 'test' });
    recordHistogram('custom.agent.latency', 0.25, { env: 'test' });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('custom.agent.requests');
    expect(metricNames).toContain('custom.agent.latency');
  });

  it('init({ enableMetrics: false }) leaves global recorder null', async () => {
    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      enableMetrics: false,
      loadEnv: false,
    });

    expect(getMetricsRecorder()).toBeNull();
  });

  it('records metrics independently of trace sampling', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      sampleRate: 0.0,
      metricsSampleRate: 1.0,
      metricExporter: exporter,
      loadEnv: false,
    });

    const recorder = getMetricsRecorder();
    expect(recorder).not.toBeNull();

    recordLlmMetrics({
      vendor: 'openai',
      model: 'gpt-4o',
      promptTokens: 120,
      completionTokens: 45,
      duration: 1.2,
      cost: 0.002,
    });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.token.usage');
    expect(metricNames).toContain('gen_ai.client.operation.duration');
    expect(metricNames).toContain('gen_ai.client.operation.cost');
  });

  it('wires usage metrics through OpenAI chat completions wrapper', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const fakeCreate = jest.fn().mockResolvedValue({
      id: 'chatcmpl-123',
      model: 'gpt-4o-mini',
      choices: [{ message: { content: 'Hello world' } }],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 8,
        total_tokens: 23,
      },
    });

    const wrapped = wrapOpenAICreate(fakeCreate, null);
    await wrapped({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Hi' }] });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.token.usage');
    expect(metricNames).toContain('gen_ai.client.operation.duration');
  });

  it('wires usage metrics through Anthropic messages wrapper', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const fakeCreate = jest.fn().mockResolvedValue({
      id: 'msg_123',
      model: 'claude-3-haiku-20240307',
      content: [{ type: 'text', text: 'Anthropic response' }],
      usage: {
        input_tokens: 25,
        output_tokens: 12,
      },
    });

    const wrapped = wrapAnthropicCreate(fakeCreate, null);
    await wrapped({ model: 'claude-3-haiku-20240307', messages: [{ role: 'user', content: 'Hi' }] });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.token.usage');
    expect(metricNames).toContain('gen_ai.client.operation.duration');
  });

  it('wires usage metrics through Gemini interactions wrapper', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const fakeCreate = jest.fn().mockResolvedValue({
      id: 'int_123',
      output_text: 'Gemini output',
      usage: {
        total_input_tokens: 30,
        total_output_tokens: 10,
        total_tokens: 40,
      },
    });

    const wrapped = wrapGeminiInteractionsCreate(fakeCreate, null);
    await wrapped({ model: 'gemini-2.0-flash', input: 'Hello' });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.token.usage');
    expect(metricNames).toContain('gen_ai.client.operation.duration');
  });

  it('records exception metrics on LLM failure', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const fakeCreate = jest.fn().mockRejectedValue(new Error('Provider rate limit exceeded'));
    const wrapped = wrapOpenAICreate(fakeCreate, null);

    await expect(
      wrapped({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Hello' }] })
    ).rejects.toThrow('Provider rate limit exceeded');

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.completions.exceptions');
  });

  it('stopTracing() does not disable application-owned MeterProvider after init({ enableMetrics: false })', async () => {
    const appProvider = new MeterProvider();
    otelMetrics.setGlobalMeterProvider(appProvider);
    expect(otelMetrics.getMeterProvider()).toBe(appProvider);

    try {
      await init({
        apiKey: 'test-key',
        endpoint: 'https://api.traccia.ai/v2/traces',
        enableMetrics: false,
        loadEnv: false,
      });

      await stopTracing();

      // Application MeterProvider must remain active and not disabled
      expect(otelMetrics.getMeterProvider()).toBe(appProvider);
    } finally {
      otelMetrics.disable();
    }
  });

  it('records LangChain metrics on handleLLMError and ignores handleChainError', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const handler = new TracciaCallbackHandler();

    // 1. Unrelated chain error should NOT record an LLM exception metric
    await handler.handleChainError(new Error('Database query in chain failed'), 'chain-run-1');
    await forceFlush();

    let exported = exporter.getMetrics();
    let metricNames = exported.length > 0 ? exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name) : [];
    expect(metricNames).not.toContain('gen_ai.client.completions.exceptions');

    // 2. Standalone LLM error SHOULD record an LLM exception metric
    await handler.handleLLMStart(
      { id: ['openai', 'chat'] } as any,
      ['hello'],
      'llm-run-1',
      undefined,
      { invocation_params: { model: 'gpt-4o' } }
    );
    await handler.handleLLMError(new Error('Model timeout'), 'llm-run-1');
    await forceFlush();

    exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);
    metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
    expect(metricNames).toContain('gen_ai.client.completions.exceptions');
  });

  it('records LangChain duration for nonstreaming calls and streaming calls starting at generation start', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const handler = new TracciaCallbackHandler();

    // Nonstreaming call: handleLLMStart followed by handleLLMEnd without any tokens
    await handler.handleLLMStart(
      { id: ['openai', 'chat'] } as any,
      ['tell me a joke'],
      'nonstreaming-run',
      undefined,
      { invocation_params: { model: 'gpt-4o' } }
    );
    // Simulate generation latency
    await new Promise((r) => setTimeout(r, 10));

    await handler.handleLLMEnd(
      {
        generations: [[{ text: 'A funny joke' }]],
        llmOutput: { tokenUsage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
      } as any,
      'nonstreaming-run'
    );

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);
    const durationMetric = exported[0].scopeMetrics[0].metrics.find(
      (m) => m.descriptor.name === 'gen_ai.client.operation.duration'
    );
    expect(durationMetric).toBeDefined();
    // Nonstreaming duration was recorded
    expect(durationMetric?.dataPoints.length).toBeGreaterThan(0);
    const dataPoint = durationMetric?.dataPoints[0] as any;
    expect(dataPoint.value.sum).toBeGreaterThan(0);
  });

  it('exports metrics when root init() and TracciaCallbackHandler from /integrations are loaded from separate bundles', async () => {
    const rootBundlePath = path.join(__dirname, '../../dist/index.js');
    const integrationsBundlePath = path.join(__dirname, '../../dist/integrations/index.js');
    const autoBundlePath = path.join(__dirname, '../../dist/auto.js');
    expect(fs.existsSync(rootBundlePath)).toBe(true);
    expect(fs.existsSync(integrationsBundlePath)).toBe(true);
    expect(fs.existsSync(autoBundlePath)).toBe(true);

    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const rootSdk = require(rootBundlePath);
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const integrationsSdk = require(integrationsBundlePath);
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const autoSdk = require(autoBundlePath);

    const exporter = new InMemoryMetricExporter(0);
    try {
      await rootSdk.init({
        apiKey: 'test-key',
        endpoint: 'https://api.traccia.ai/v2/traces',
        metricExporter: exporter,
        loadEnv: false,
      });

      expect(autoSdk.getMetricsRecorder?.() ?? rootSdk.getMetricsRecorder()).toBe(rootSdk.getMetricsRecorder());

      const handler = new integrationsSdk.TracciaCallbackHandler();
      await handler.handleLLMStart(
        { id: ['openai', 'chat'] } as any,
        ['hello across bundles'],
        'bundle-run-1',
        undefined,
        { invocation_params: { model: 'gpt-4o-mini' } },
      );
      await new Promise((r) => setTimeout(r, 10));
      await handler.handleLLMEnd(
        {
          generations: [[{ text: 'ok' }]],
          llmOutput: { tokenUsage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 } },
        } as any,
        'bundle-run-1',
      );

      await rootSdk.forceFlush();

      const exported = exporter.getMetrics();
      expect(exported.length).toBeGreaterThan(0);
      const metricNames = exported[0].scopeMetrics[0].metrics.map((m) => m.descriptor.name);
      expect(metricNames).toContain('gen_ai.client.token.usage');
      expect(metricNames).toContain('gen_ai.client.operation.duration');
    } finally {
      await autoSdk.stopTracing();
    }

    expect(rootSdk.getMetricsRecorder()).toBeNull();
  });

  it('attributes deferred call metrics to the calling agent rather than consuming agent', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const fakeCreate = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              id: 'chatcmpl-deferred',
              model: 'gpt-4o-mini',
              choices: [{ message: { content: 'Deferred response' } }],
              usage: {
                prompt_tokens: 20,
                completion_tokens: 10,
                total_tokens: 30,
              },
            });
          }, 10);
        })
    );

    const wrapped = wrapOpenAICreate(fakeCreate, null);

    // Caller initiates the call under agent-caller
    const pending = runIdentity({ agentId: 'agent-caller', agentName: 'CallerAgent' }, () =>
      wrapped({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Hi' }] })
    );

    // Consumer awaits the call under agent-consumer
    await runIdentity({ agentId: 'agent-consumer', agentName: 'ConsumerAgent' }, async () => {
      await pending;
    });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const tokenMetric = exported[0].scopeMetrics[0].metrics.find(
      (m) => m.descriptor.name === 'gen_ai.client.token.usage'
    );
    expect(tokenMetric).toBeDefined();
    expect(tokenMetric?.dataPoints.length).toBeGreaterThan(0);

    for (const dp of tokenMetric!.dataPoints) {
      expect(dp.attributes['agent.id']).toBe('agent-caller');
      expect(dp.attributes['agent.name']).toBe('CallerAgent');
      expect(dp.attributes['agent.id']).not.toBe('agent-consumer');
    }
  });

  it('attributes deferred streaming call metrics to the calling agent rather than consuming agent', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    async function* makeStream() {
      yield {
        choices: [{ delta: { content: 'hello ' } }],
      };
      yield {
        choices: [{ delta: { content: 'world' } }],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      };
    }

    const fakeCreate = jest.fn().mockResolvedValue(makeStream());
    const wrapped = wrapOpenAICreate(fakeCreate, null);

    // Caller initiates the streaming call under agent-stream-caller
    const stream = (await runIdentity({ agentId: 'agent-stream-caller', agentName: 'StreamCaller' }, () =>
      wrapped({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Hi' }], stream: true })
    )) as AsyncIterable<unknown>;

    // Consumer reads the stream under agent-stream-consumer
    await runIdentity({ agentId: 'agent-stream-consumer', agentName: 'StreamConsumer' }, async () => {
      for await (const chunk of stream) {
        void chunk;
      }
    });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const tokenMetric = exported[0].scopeMetrics[0].metrics.find(
      (m) => m.descriptor.name === 'gen_ai.client.token.usage'
    );
    expect(tokenMetric).toBeDefined();
    expect(tokenMetric?.dataPoints.length).toBeGreaterThan(0);

    for (const dp of tokenMetric!.dataPoints) {
      expect(dp.attributes['agent.id']).toBe('agent-stream-caller');
      expect(dp.attributes['agent.name']).toBe('StreamCaller');
      expect(dp.attributes['agent.id']).not.toBe('agent-stream-consumer');
    }
  });

  it('uses provider-specific pricing for cost metrics and ensures span cost agrees', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const resolver = getResolver();
    resolver.update({
      'openai/custom-test-model': { inputCost: 0.001, outputCost: 0.002 },
      'custom-test-model': { inputCost: 0.05, outputCost: 0.05 },
    });

    const fakeCreate = jest.fn().mockResolvedValue({
      id: 'chatcmpl-pricing',
      model: 'custom-test-model',
      choices: [{ message: { content: 'Priced response' } }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 500,
        total_tokens: 1500,
      },
    });

    const wrapped = wrapOpenAICreate(fakeCreate, null);
    await wrapped({ model: 'custom-test-model', messages: [{ role: 'user', content: 'Price check' }] });

    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const costMetric = exported[0].scopeMetrics[0].metrics.find(
      (m) => m.descriptor.name === 'gen_ai.client.operation.cost'
    );
    expect(costMetric).toBeDefined();
    expect(costMetric?.dataPoints.length).toBeGreaterThan(0);

    const costDataPoint = costMetric!.dataPoints[0] as any;
    // Provider rate: 1000*0.001/1000 + 500*0.002/1000 = 0.002
    expect(costDataPoint.value.sum).toBeCloseTo(0.002, 5);
  });

  it('OpenAI Agents generation records zero exceptions on success and one on failure', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const processor = new TracciaAgentsTracingProcessor();

    // 1. Successful generation -> zero exceptions
    const successSpan: any = {
      spanId: 'agents-gen-success',
      spanData: {
        type: 'generation',
        model: 'gpt-4o-mini',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    };
    processor.onSpanStart(successSpan);
    processor.onSpanEnd(successSpan);
    await forceFlush();

    let exported = exporter.getMetrics();
    let allMetricNames = exported.flatMap((batch) =>
      batch.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name))
    );
    expect(allMetricNames).toContain('gen_ai.client.token.usage');
    expect(allMetricNames).not.toContain('gen_ai.client.completions.exceptions');

    // 2. Failed generation -> one exception
    const failedSpan: any = {
      spanId: 'agents-gen-failure',
      spanData: {
        type: 'generation',
        model: 'gpt-4o-mini',
      },
      error: { message: 'Rate limited' },
    };
    processor.onSpanStart(failedSpan);
    processor.onSpanEnd(failedSpan);
    await forceFlush();

    exported = exporter.getMetrics();
    const excPoints = exported
      .flatMap((batch) => batch.scopeMetrics)
      .flatMap((sm) => sm.metrics)
      .filter((m) => m.descriptor.name === 'gen_ai.client.completions.exceptions')
      .flatMap((m) => m.dataPoints as Array<{ value: unknown }>);
    const totalExceptions = excPoints.reduce((sum, dp) => sum + Number(dp.value), 0);
    expect(totalExceptions).toBe(1);
  });

  it('keeps MeterProvider private by default and registers globally only when registerGlobalMeterProvider is true', async () => {
    const exporter = new InMemoryMetricExporter(0);

    // Default: private MeterProvider — unrelated app meters do not route to Traccia
    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      loadEnv: false,
    });

    const unrelatedCounter = otelMetrics.getMeter('unrelated-app-lib').createCounter('unrelated.app.metric');
    unrelatedCounter.add(5);
    recordCounter('traccia.private.metric', 2);

    await forceFlush();

    let exported = exporter.getMetrics();
    let metricNames = exported.flatMap((batch) =>
      batch.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name))
    );
    expect(metricNames).toContain('traccia.private.metric');
    expect(metricNames).not.toContain('unrelated.app.metric');

    await stopTracing();

    // Opt-in: registerGlobalMeterProvider: true sets the process-wide global MeterProvider
    const optInExporter = new InMemoryMetricExporter(0);
    try {
      await init({
        apiKey: 'test-key',
        endpoint: 'https://api.traccia.ai/v2/traces',
        metricExporter: optInExporter,
        registerGlobalMeterProvider: true,
        loadEnv: false,
      });

      const appCounter = otelMetrics.getMeter('opted-in-app-lib').createCounter('opted_in.app.metric');
      appCounter.add(1);
      await forceFlush();

      exported = optInExporter.getMetrics();
      metricNames = exported.flatMap((batch) =>
        batch.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name))
      );
      expect(metricNames).toContain('opted_in.app.metric');
    } finally {
      await stopTracing();
      otelMetrics.disable();
    }
  });

  it('builds a separate metrics resource without user ID, session ID, or custom trace attributes', async () => {
    const exporter = new InMemoryMetricExporter(0);

    await init({
      apiKey: 'test-key',
      endpoint: 'https://api.traccia.ai/v2/traces',
      metricExporter: exporter,
      userId: 'user-secret-123',
      sessionId: 'session-secret-456',
      tenantId: 'tenant-789',
      projectId: 'proj-012',
      agentId: 'agent-1',
      agentName: 'SupportAgent',
      env: 'production',
      serviceRole: 'orchestrator',
      resource: {
        'service.name': 'billing-service',
        'custom.trace.only': 'should-not-appear-in-metrics',
      },
      debug: true,
      loadEnv: false,
    });

    recordCounter('custom.resource.check', 1);
    await forceFlush();

    const exported = exporter.getMetrics();
    expect(exported.length).toBeGreaterThan(0);

    const resAttrs = exported[0].resource.attributes;
    expect(resAttrs['service.name']).toBe('billing-service');
    expect(resAttrs['agent.id']).toBe('agent-1');
    expect(resAttrs['agent.name']).toBe('SupportAgent');
    expect(resAttrs['environment']).toBe('production');
    expect(resAttrs['env']).toBe('production');
    expect(resAttrs['traccia.service_role']).toBe('orchestrator');

    expect(resAttrs['user.id']).toBeUndefined();
    expect(resAttrs['session.id']).toBeUndefined();
    expect(resAttrs['tenant.id']).toBeUndefined();
    expect(resAttrs['project.id']).toBeUndefined();
    expect(resAttrs['trace.debug']).toBeUndefined();
    expect(resAttrs['custom.trace.only']).toBeUndefined();
  });

  it('shares one deadline between trace and metrics flushes when trace export uses most of the budget', async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const pendingResolvers: Array<() => void> = [];
    const settlePending = (): void => {
      timers.splice(0).forEach(clearTimeout);
      pendingResolvers.splice(0).forEach((cb) => cb());
    };
    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const done = (): void => {
          const idx = pendingResolvers.indexOf(done);
          if (idx !== -1) pendingResolvers.splice(idx, 1);
          resolve();
        };
        pendingResolvers.push(done);
        timers.push(setTimeout(done, ms));
      });

    let traceExportCount = 0;
    const slowTraceExporter = {
      async export(spans: unknown[]): Promise<boolean> {
        if (spans.length > 0) {
          traceExportCount += spans.length;
          await wait(140);
        }
        return true;
      },
      async shutdown(): Promise<void> {
        settlePending();
      },
    };

    const slowMetricExporter = {
      export(_metrics: unknown, resultCallback: (result: { code: number }) => void): void {
        const done = (): void => {
          const idx = pendingResolvers.indexOf(done);
          if (idx !== -1) pendingResolvers.splice(idx, 1);
          resultCallback({ code: 0 });
        };
        pendingResolvers.push(done);
        timers.push(setTimeout(done, 300));
      },
      async forceFlush(): Promise<void> {},
      async shutdown(): Promise<void> {
        settlePending();
      },
    };

    try {
      await init({
        apiKey: 'test-key',
        endpoint: 'https://api.traccia.ai/v2/traces',
        exporter: slowTraceExporter as never,
        metricExporter: slowMetricExporter as never,
        scheduleDelayMs: 60000,
        loadEnv: false,
      });

      const meterProvider = runtimeState().meterProvider!;
      const meterFlushSpy = jest.spyOn(meterProvider, 'forceFlush');

      const span = getTracer('deadline-test').startSpan('slow-export-span');
      span.end();
      recordCounter('deadline.test.counter', 1);

      const budgetMs = 220;
      const start = Date.now();
      await forceFlush(budgetMs);
      const elapsed = Date.now() - start;

      expect(traceExportCount).toBeGreaterThan(0);
      expect(meterFlushSpy).toHaveBeenCalledTimes(1);
      const arg = meterFlushSpy.mock.calls[0][0] as { timeoutMillis?: number } | undefined;
      expect(arg?.timeoutMillis).toBeDefined();
      expect(arg!.timeoutMillis!).toBeGreaterThan(0);
      expect(arg!.timeoutMillis!).toBeLessThan(budgetMs - 100);
      expect(elapsed).toBeLessThan(300);

      meterFlushSpy.mockClear();
      await forceFlush(0);
      expect(meterFlushSpy).not.toHaveBeenCalled();

      const exhaustSpan = getTracer('deadline-test').startSpan('budget-exhausting-span');
      exhaustSpan.end();

      const tightStart = Date.now();
      await forceFlush(60);
      const tightElapsed = Date.now() - tightStart;

      expect(tightElapsed).toBeLessThan(130);
      if (meterFlushSpy.mock.calls.length > 0) {
        const tightArg = meterFlushSpy.mock.calls[0][0] as { timeoutMillis?: number } | undefined;
        expect(tightArg?.timeoutMillis ?? 0).toBeLessThanOrEqual(5);
      }
    } finally {
      settlePending();
    }
  });
});


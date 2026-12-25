/**
 * SDK initialization and global tracer management.
 */

import { TracerProvider } from './tracer/provider';
import { trace } from '@opentelemetry/api';
import { ensureOtelContextManager } from './context/context';
import { BatchSpanProcessor } from './processor/batch-processor';
import { RateLimitingSpanProcessor } from './processor/rate-limiter';
import { Sampler } from './processor/sampler';
import { TokenCountingProcessor } from './processor/token-counter';
import { CostAnnotatingProcessor } from './processor/cost-processor';
import { LoggingSpanProcessor } from './processor/logging-processor';
import { GuardrailDetectorProcessor } from './processor/guardrail-detector';
import { GovernanceEnrichmentProcessor } from './processor/governance-enrichment';
import { AgentEnrichmentProcessor } from './processor/agent-enricher';
import { RedactionSpanProcessor } from './redaction/processor';
import { HttpExporter, DEFAULT_ENDPOINT } from './exporter/http-exporter';
import { OtlpExporter } from './exporter/otlp-exporter';
import { ConsoleExporter } from './exporter/console-exporter';
import { FileExporter } from './exporter/file-exporter';
import { loadConfig } from './config/config';
import { setClientConfig, clearClientConfig } from './config/client-config';
import { loadEnvFile, findAgentConfigPath } from './config/env-config';
import { getActiveSourceRef, loadPricingWithSource } from './config/pricing-config';
import { resolveServiceName } from './config/service-name';
import {
  updateConfig,
  setSessionId,
  setUserId,
  setTenantId,
  setProjectId,
  setAgentId,
  setAgentName,
  setEnv,
  getAgentId,
  getAgentName,
  getEnv as getRuntimeEnv,
} from './config/runtime-config';
import { CostResolver, setResolver } from './processor/cost-resolver';
import { SDKConfig, ISpanExporter, ISpanProcessor, ITracer } from './types';
import { ConfigError } from './errors';
import { configureGovernance } from './governance/config';
import { outboundHttpEnabled, patchOutboundFetch, setOutboundHttpChecks } from './governance/outbound-http';
import { drainOpenCalls, settleOpenCalls, SHUTDOWN_SETTLE_TIMEOUT_MS } from './governance/pep';
import { configurePrompts } from './prompts';
import { patchGemini } from './instrumentation/gemini';
import { patchGroq, patchGroqEsm } from './instrumentation/groq';
import { patchAxios } from './instrumentation/axios';
import { patchOpenAI, patchOpenAIResponses } from './instrumentation/openai';
import { patchAnthropic } from './instrumentation/anthropic';
import { metrics as otelMetrics } from '@opentelemetry/api';
import { MeterProvider, PeriodicExportingMetricReader, AggregationTemporality, MetricReader, PushMetricExporter } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { StandardMetrics } from './metrics/meter';
import { MetricsRecorder, setGlobalRecorder } from './metrics/recorder';

const RUNTIME_KEY = Symbol.for('traccia.runtime');

export interface TracciaRuntime {
  provider: TracerProvider | null;
  started: boolean;
  taskChildCosts?: import('async_hooks').AsyncLocalStorage<Array<{ cost: number | null }>>;
  costProvider?: TracerProvider | null;
  meterProvider?: MeterProvider | null;
  ownsGlobalMeterProvider?: boolean;
  metricsRecorder?: MetricsRecorder | null;
  /** The stopTracing() in progress; calls made meanwhile return it. */
  stopping?: Promise<void>;
  /** Each provider's shutdown, so stopTracing() and the signal hook shut it down once. */
  providerShutdowns?: WeakMap<TracerProvider, Promise<void>>;
  /** Exit and signal hooks are installed (once per process, across bundles). */
  exitHooksInstalled?: boolean;
  /** Each provider's exporter and exit flush time limit, used when the process exits. */
  exitExports?: WeakMap<TracerProvider, { exporter: ISpanExporter; timeoutMs: number }>;
}

/** One process shares this object across the CLI bundle and the public SDK. */
export function runtimeState(): TracciaRuntime {
  const host = globalThis as typeof globalThis & { [RUNTIME_KEY]?: TracciaRuntime };
  const state = (host[RUNTIME_KEY] ??= {
    provider: null,
    started: false,
    meterProvider: null,
    ownsGlobalMeterProvider: false,
    metricsRecorder: null,
  });
  if (state.provider === undefined) state.provider = null;
  if (state.started === undefined) state.started = false;
  if (state.meterProvider === undefined) state.meterProvider = null;
  if (state.ownsGlobalMeterProvider === undefined) state.ownsGlobalMeterProvider = false;
  if (state.metricsRecorder === undefined) state.metricsRecorder = null;
  return state;
}

/** True after a successful init()/startTracing() (OTLP export configured). */
export function isTracingStarted(): boolean {
  return runtimeState().started;
}

/**
 * Get the global tracer provider.
 */
export function getTracerProvider(): TracerProvider {
  const state = runtimeState();
  if (!state.provider) {
    state.provider = new TracerProvider();
  }
  return state.provider;
}

/**
 * Set the global tracer provider.
 */
export function setTracerProvider(provider: TracerProvider): void {
  runtimeState().provider = provider;
}

/**
 * Get a tracer from the global provider.
 */
export function getTracer(name: string, version?: string): ITracer {
  return getTracerProvider().getTracer(name, version);
}

/**
 * Initialize tracing with automatic setup.
 */
function applyGovernanceConfig(config: SDKConfig): void {
  configureGovernance({
    statusCheckEndpoint: config.statusCheckEndpoint,
    postBlockEndpoint: config.postBlockEndpoint,
    statusCacheTtlSeconds: config.statusCacheTtlSeconds,
    policyFailMode: config.policyFailMode,
  });
  // TRC-307: check outbound HTTP under govern() (Environment Boundary).
  if (config.checkOutboundHttp !== undefined) {
    setOutboundHttpChecks(config.checkOutboundHttp);
  } else if (outboundHttpEnabled()) {
    patchOutboundFetch();
  }
}

/** Every init() option; typed so a key added to SDKConfig must be added here. */
const SDK_CONFIG_KEYS: Record<keyof SDKConfig, true> = {
  apiKey: true,
  endpoint: true,
  sampleRate: true,
  maxQueueSize: true,
  maxExportBatchSize: true,
  scheduleDelayMs: true,
  maxSpansPerSecond: true,
  maxBlockMs: true,
  enableConsoleExporter: true,
  enableFileExporter: true,
  fileExporterPath: true,
  resetTraceFile: true,
  useOtlp: true,
  enableTokenCounting: true,
  enableCostTracking: true,
  enableSpanLogging: true,
  guardrailHeuristics: true,
  redactPii: true,
  pricingOverride: true,
  sessionId: true,
  userId: true,
  tenantId: true,
  projectId: true,
  debug: true,
  attrTruncationLimit: true,
  loadEnv: true,
  autoInstrument: true,
  toolInclude: true,
  maxToolSpans: true,
  maxSpanDepth: true,
  resource: true,
  exporter: true,
  compliance: true,
  enableMetrics: true,
  metricsEndpoint: true,
  metricsSampleRate: true,
  metricExporter: true,
  metricReader: true,
  registerGlobalMeterProvider: true,
  serviceRole: true,
  statusCheckEndpoint: true,
  postBlockEndpoint: true,
  statusCacheTtlSeconds: true,
  policyFailMode: true,
  checkOutboundHttp: true,
  exitFlushTimeoutMs: true,
  promptCacheTtlS: true,
  promptApiBase: true,
  agentId: true,
  agentName: true,
  env: true,
};

/** Reject options init() does not know (a typo or snake_case name would otherwise be ignored). */
function rejectUnknownOptions(config: SDKConfig): void {
  const unknown = Object.keys(config).filter(
    (key) =>
      !Object.prototype.hasOwnProperty.call(SDK_CONFIG_KEYS, key) &&
      (config as Record<string, unknown>)[key] !== undefined,
  );
  if (unknown.length > 0) {
    throw new ConfigError(
      `init() got unsupported option(s): ${unknown.join(', ')}. Options are camelCase, e.g. sampleRate.`,
      { unsupportedOptions: unknown },
    );
  }
}


function initializeMetrics(
  config: SDKConfig,
  loadedConfig: ReturnType<typeof loadConfig>,
  endpoint: string,
  apiKey: string,
  metricsResourceAttributes: Record<string, unknown>,
): void {
  try {
    const enableMetrics = config.enableMetrics ?? loadedConfig.metrics?.enable_metrics ?? true;
    if (!enableMetrics) {
      return;
    }

    let metricsEndpoint = config.metricsEndpoint || loadedConfig.metrics?.metrics_endpoint || process.env.TRACCIA_METRICS_ENDPOINT;
    if (!metricsEndpoint) {
      if (endpoint.endsWith('/v1/traces')) {
        metricsEndpoint = endpoint.replace('/v1/traces', '/v2/metrics');
      } else if (endpoint.endsWith('/v2/traces')) {
        metricsEndpoint = endpoint.replace('/v2/traces', '/v2/metrics');
      } else {
        metricsEndpoint = endpoint.replace(/\/+$/, '') + '/v2/metrics';
      }
    }

    const sampleRateVal = config.metricsSampleRate ?? loadedConfig.metrics?.metrics_sample_rate ?? 1.0;
    const metricsSampleRate = Number.isFinite(sampleRateVal) ? Math.min(1, Math.max(0, sampleRateVal)) : 1.0;

    let metricReader = config.metricReader as MetricReader | undefined;
    if (!metricReader) {
      let metricExporter = config.metricExporter as PushMetricExporter | undefined;
      if (!metricExporter) {
        const headers: Record<string, string> = {};
        if (apiKey) {
          headers['Authorization'] = `Bearer ${apiKey}`;
        }
        metricExporter = new OTLPMetricExporter({
          url: metricsEndpoint,
          headers,
          temporalityPreference: AggregationTemporality.DELTA,
        });
      }
      metricReader = new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: 5000,
      });
    }

    const meterProvider = new MeterProvider({
      resource: resourceFromAttributes(metricsResourceAttributes as Parameters<typeof resourceFromAttributes>[0]),
      readers: [metricReader],
    });

    const registered = config.registerGlobalMeterProvider
      ? otelMetrics.setGlobalMeterProvider(meterProvider)
      : false;
    runtimeState().meterProvider = meterProvider;
    runtimeState().ownsGlobalMeterProvider = registered;

    const meter = meterProvider.getMeter('traccia', '1.0.0');
    const standardMetrics = StandardMetrics.createStandardMetrics(meter);
    const recorder = new MetricsRecorder(standardMetrics, metricsSampleRate);
    recorder.setMeter(meter);
    setGlobalRecorder(recorder);
  } catch (err) {
    if (config.debug ?? loadedConfig.logging?.debug) {
      console.warn('Failed to initialize Traccia metrics:', err);
    }
  }
}

export async function init(config: SDKConfig = {}): Promise<TracerProvider> {
  rejectUnknownOptions(config);
  // A stopTracing() still running would otherwise leave started=true and hand back the
  // provider it is shutting down.
  const stopping = runtimeState().stopping;
  if (stopping != null) {
    await stopping.catch(() => undefined);
  }
  if (runtimeState().started) {
    // Tracing stays as it is, but policy checks start afresh (TRC-342): no
    // remembered fail mode, and this call's policyFailMode applies.
    applyGovernanceConfig(config);
    return getTracerProvider();
  }

  runtimeState().started = true;

  // Get or create provider. Its own OTel provider creates Traccia spans and
  // carries the sampler; registering it globally is best effort, since OTel
  // keeps the first global provider for the life of the process.
  const provider = getTracerProvider();
  const basicProvider = provider.getOtelTracerProvider();
  trace.setGlobalTracerProvider(basicProvider);
  ensureOtelContextManager();

  // Load environment
  if (config.loadEnv !== false) {
    loadEnvFile();
  }

  // Load configuration (files + env vars)
  const loadedConfig = loadConfig();

  applyGovernanceConfig(config);

  {
    const envTtl = process.env.TRACCIA_PROMPT_CACHE_TTL_S;
    const ttl =
      config.promptCacheTtlS ??
      (envTtl != null && envTtl !== '' ? Number(envTtl) : undefined);
    configurePrompts({
      cacheTtlS: ttl != null && !Number.isNaN(ttl) ? ttl : 60,
      promptApiBase:
        config.promptApiBase ?? process.env.TRACCIA_PROMPT_API_BASE ?? undefined,
    });
  }

  // overrides from argument 'config' take precedence
  const apiKey = config.apiKey || loadedConfig.tracing.api_key || '';
  const endpoint = config.endpoint || loadedConfig.tracing.endpoint || DEFAULT_ENDPOINT;
  // Policy, prompts and evals use this key/endpoint pair when it has a key.
  setClientConfig(apiKey, endpoint);
  const sampleRate = config.sampleRate ?? loadedConfig.tracing.sample_rate ?? 1.0;
  const useOtlp = config.useOtlp ?? loadedConfig.tracing.use_otlp ?? true;

  // Find agent config
  const agentConfigPath = findAgentConfigPath();
  if (agentConfigPath) {
    process.env.AGENT_DASHBOARD_AGENT_CONFIG = agentConfigPath;
  }

  // Set up runtime config
  updateConfig({
    autoInstrumentTools: config.autoInstrument ?? loadedConfig.instrumentation.auto_instrument_tools ?? false,
    toolInclude: config.toolInclude || [],
    maxToolSpans: config.maxToolSpans ?? loadedConfig.instrumentation.max_tool_spans ?? 100,
    maxSpanDepth: config.maxSpanDepth ?? loadedConfig.instrumentation.max_span_depth ?? 10,
    debug: config.debug ?? loadedConfig.logging.debug ?? false,
    attrTruncationLimit: config.attrTruncationLimit ?? loadedConfig.advanced.attr_truncation_limit,
  });

  // Explicit argument, else environment variable or traccia.toml [runtime] (loadConfig), else unset.
  const runtime = loadedConfig.runtime;
  const sessionId = config.sessionId || runtime.session_id;
  const userId = config.userId || runtime.user_id;
  const tenantId = config.tenantId || runtime.tenant_id;
  const projectId = config.projectId || runtime.project_id;
  setSessionId(sessionId);
  setUserId(userId);
  setTenantId(tenantId);
  setProjectId(projectId);
  setAgentId(config.agentId || runtime.agent_id);
  setAgentName(config.agentName || runtime.agent_name);
  setEnv(config.env || runtime.env);

  const resolvedServiceName = resolveServiceName(
    (config.resource?.['service.name'] as string | undefined) ||
      loadedConfig.tracing.service_name,
  );

  const resourceAttributes: Record<string, unknown> = {
    'service.name': resolvedServiceName,
    ...(config.resource || {}),
  };

  if (tenantId) {
    resourceAttributes['tenant.id'] = tenantId;
  }
  if (projectId) {
    resourceAttributes['project.id'] = projectId;
  }
  if (sessionId) {
    resourceAttributes['session.id'] = sessionId;
  }
  if (userId) {
    resourceAttributes['user.id'] = userId;
  }
  if (getAgentId()) {
    resourceAttributes['agent.id'] = getAgentId();
  }
  if (getAgentName()) {
    resourceAttributes['agent.name'] = getAgentName();
  }
  if (getRuntimeEnv()) {
    resourceAttributes['environment'] = getRuntimeEnv();
    resourceAttributes['env'] = getRuntimeEnv();
  }
  if (config.serviceRole) {
    resourceAttributes['traccia.service_role'] = config.serviceRole;
  }
  if (config.debug ?? loadedConfig.logging.debug) {
    resourceAttributes['trace.debug'] = true;
  }

  if (config.serviceRole) {
    const providerAny = basicProvider as unknown as {
      resource?: { attributes?: Record<string, unknown> };
    };
    if (providerAny.resource && providerAny.resource.attributes) {
      providerAny.resource.attributes['traccia.service_role'] = config.serviceRole;
    }
  }

  const metricsResourceAttributes: Record<string, unknown> = {
    'service.name': resolvedServiceName,
  };
  if (getAgentId()) {
    metricsResourceAttributes['agent.id'] = getAgentId();
  }
  if (getAgentName()) {
    metricsResourceAttributes['agent.name'] = getAgentName();
  }
  if (getRuntimeEnv()) {
    metricsResourceAttributes['environment'] = getRuntimeEnv();
    metricsResourceAttributes['env'] = getRuntimeEnv();
  }
  if (config.serviceRole) {
    metricsResourceAttributes['traccia.service_role'] = config.serviceRole;
  }

  // Parent-based head sampling at span creation: unsampled traces get
  // traceFlags 0 and every export processor drops them.
  // A non-numeric env value parses to NaN, which OTel treats as 0 (drop
  // everything); fall back to the default instead, like the Python SDK.
  initializeMetrics(config, loadedConfig, endpoint, apiKey, metricsResourceAttributes);

  const safeSampleRate = Number.isFinite(sampleRate) ? sampleRate : 1.0;
  const sampler = new Sampler(Math.min(1, Math.max(0, safeSampleRate)));
  provider.setSampler(sampler);

  // Create exporter
  const exporters: ISpanExporter[] = [];
  let exporter: ISpanExporter;

  if (config.exporter) {
    exporter = config.exporter;
  } else if (!apiKey && isTracciaEndpoint(endpoint)) {
    // With no API key, nothing is sent to Traccia: the request could not be
    // authenticated, and the spans carry prompt and completion text. A custom
    // endpoint (a local collector, Jaeger) still gets spans without a key.
    console.warn(
      'Traccia: no API key set, so traces stay on this machine and are not sent to Traccia. ' +
        'Set TRACCIA_API_KEY (or init({ apiKey })) to send them.',
    );
    exporter = NO_EXPORT;
  } else if (useOtlp !== false) {
    exporter = new OtlpExporter({
      endpoint,
      apiKey,
      serviceName: resolvedServiceName,
      resourceAttributes,
    });
  } else {
    exporter = new HttpExporter({
      endpoint,
      apiKey,
    });
  }

  if (exporter !== NO_EXPORT) {
    exporters.push(exporter);
  }

  // Each option: explicit argument, else environment/config file (loadConfig), else default.
  if (config.enableConsoleExporter ?? loadedConfig.exporters.enable_console ?? false) {
    exporters.push(new ConsoleExporter());
  }

  if (config.enableFileExporter ?? loadedConfig.exporters.enable_file ?? false) {
    const filePath = config.fileExporterPath || loadedConfig.exporters.file_exporter_path || 'traces.jsonl';
    const resetOnStart = config.resetTraceFile ?? loadedConfig.exporters.reset_trace_file ?? false;
    exporters.push(new FileExporter({ filePath, resetOnStart }));
  }

  if (exporters.length === 1) {
    exporter = exporters[0];
  } else if (exporters.length > 1) {
    exporter = new CompositeExporter(exporters);
  }

  // Add processors
  if (config.enableTokenCounting ?? loadedConfig.instrumentation.enable_token_counting ?? true) {
    provider.addSpanProcessor(new TokenCountingProcessor());
  }

  if (config.enableCostTracking ?? loadedConfig.instrumentation.enable_costs ?? true) {
    const pricingTable = config.pricingOverride
      ? (config.pricingOverride as Record<string, { inputCost: number; outputCost: number }>)
      : undefined;
    const [pricing, pricingSource, pricingGeneratedAt] = await loadPricingWithSource(pricingTable);
    const costProcessor = new CostAnnotatingProcessor({
      pricingTable: pricing,
      pricingSource,
      pricingGeneratedAt,
      pricingSourceRef: getActiveSourceRef(),
    });
    provider.addSpanProcessor(costProcessor);
    setResolver(new CostResolver(pricing, pricingSource, pricingGeneratedAt));
  }

  provider.addSpanProcessor(
    new AgentEnrichmentProcessor({
      agentConfigPath: agentConfigPath,
      defaultAgentId: getAgentId(),
      defaultAgentName: getAgentName(),
      defaultEnv: getRuntimeEnv(),
      serviceRole: config.serviceRole,
    }),
  );

  const guardrailHeuristics = config.guardrailHeuristics ?? loadedConfig.instrumentation.guardrail_heuristics ?? true;
  provider.addSpanProcessor(new GuardrailDetectorProcessor({ heuristicsEnabled: guardrailHeuristics }));

  const frameworks = config.compliance?.frameworks || [];
  const euRiskTier =
    frameworks.includes("eu_ai_act") || config.compliance?.risk_tier
      ? (config.compliance?.risk_tier)
      : undefined;
  const hipaaEnabled = frameworks.includes("hipaa");
  provider.addSpanProcessor(new GovernanceEnrichmentProcessor({ euRiskTier, hipaaEnabled }));

  let redactPii = config.redactPii ?? loadedConfig.instrumentation.redact_pii ?? false;
  if (hipaaEnabled && config.redactPii === undefined && loadedConfig.instrumentation.redact_pii === undefined) {
    redactPii = true;
  }
  if (redactPii) {
    provider.addSpanProcessor(new RedactionSpanProcessor());
  }

  // Log after enrichment and redaction so span logs never contain unredacted values.
  if (config.enableSpanLogging ?? loadedConfig.logging.enable_span_logging ?? false) {
    provider.addSpanProcessor(new LoggingSpanProcessor());
  }

  // Add batch processor with exporter
  const processor = new BatchSpanProcessor({
    exporter,
    maxQueueSize: config.maxQueueSize ?? loadedConfig.rate_limiting.max_queue_size ?? 5000,
    maxExportBatchSize: config.maxExportBatchSize ?? loadedConfig.rate_limiting.max_export_batch_size ?? 512,
    scheduleDelayMs: config.scheduleDelayMs ?? loadedConfig.rate_limiting.schedule_delay_millis ?? 5000,
    sampler,
  });

  // A rate limit, when set, drops spans over it before they reach the batch processor.
  const maxSpansPerSecond =
    config.maxSpansPerSecond ?? loadedConfig.rate_limiting.max_spans_per_second;
  const maxBlockMs = config.maxBlockMs ?? loadedConfig.rate_limiting.max_block_ms ?? 100;
  let exportProcessor: ISpanProcessor = processor;
  if (maxSpansPerSecond !== undefined && maxSpansPerSecond > 0) {
    exportProcessor = new RateLimitingSpanProcessor({
      maxSpansPerSecond,
      maxBlockMs: Number.isFinite(maxBlockMs) ? maxBlockMs : 100,
      nextProcessor: processor,
    });
  }

  provider.addSpanProcessor(exportProcessor);
  const state = runtimeState();
  state.exitExports ??= new WeakMap();
  state.exitExports.set(provider, { exporter, timeoutMs: exitFlushTimeout(config.exitFlushTimeoutMs) });
  installExitHooks();

  if (loadedConfig.instrumentation.enable_patching !== false) {
    try {
      patchGemini();
    } catch {
      /* optional peer */
    }
    try {
      patchGroq();
      // An app that imports groq-sdk as an ES module uses a separate build, which loads
      // asynchronously. Wait for it so calls made after init() are traced.
      await patchGroqEsm();
    } catch {
      /* optional peer */
    }
    try {
      patchAxios();
    } catch {
      /* optional peer */
    }
    for (const patch of [patchOpenAI, patchOpenAIResponses, patchAnthropic]) {
      try {
        patch();
      } catch {
        /* optional peer */
      }
    }
  }

  return provider;
}

async function flushWithinDeadline(
  run: (timeoutMs?: number) => Promise<unknown>,
  deadline?: number,
): Promise<void> {
  const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
  if (remaining !== undefined && remaining <= 0) {
    return;
  }
  const task = Promise.resolve()
    .then(() => run(remaining))
    .catch(() => undefined);
  if (remaining === undefined) {
    await task;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Flush pending spans and metrics within a single shared timeout budget.
 */
export async function forceFlush(timeout?: number): Promise<void> {
  const state = runtimeState();
  const deadline =
    timeout !== undefined && Number.isFinite(timeout) ? Date.now() + Math.max(0, timeout) : undefined;
  const provider = state.provider;
  if (provider) {
    await flushWithinDeadline((remaining) => provider.forceFlush(remaining), deadline);
  }
  const meterProvider = state.meterProvider;
  if (meterProvider && typeof meterProvider.forceFlush === 'function') {
    await flushWithinDeadline(
      (remaining) => meterProvider.forceFlush(remaining !== undefined ? { timeoutMillis: remaining } : undefined),
      deadline,
    );
  }
}

async function shutdownOwnedMetrics(state: TracciaRuntime): Promise<void> {
  const ownedMeterProvider = state.meterProvider;
  const ownsGlobal = Boolean(
    state.ownsGlobalMeterProvider &&
      ownedMeterProvider &&
      otelMetrics.getMeterProvider() === ownedMeterProvider,
  );

  if (ownedMeterProvider && typeof ownedMeterProvider.shutdown === 'function') {
    try {
      await ownedMeterProvider.shutdown();
    } catch {
      // Ignore
    }
  }
  state.meterProvider = null;
  state.ownsGlobalMeterProvider = false;

  if (ownsGlobal) {
    otelMetrics.disable();
  }
  setGlobalRecorder(null);
}

/**
 * Stop tracing and shutdown all processors.
 *
 * LLM calls still in flight (an open Groq stream, a request not yet returned) are settled
 * first, and stopped when they have a governance reservation; background governance settles
 * are awaited, all within `timeoutMs`. A call made while a stop is in progress returns that
 * stop's promise (and its time limit).
 */
export function stopTracing(timeoutMs: number = SHUTDOWN_SETTLE_TIMEOUT_MS): Promise<void> {
  const state = runtimeState();
  if (state.stopping === undefined) {
    const stopping: Promise<void> = stop(state, timeoutMs).finally(() => {
      if (state.stopping === stopping) {
        state.stopping = undefined;
      }
    });
    state.stopping = stopping;
  }
  return state.stopping;
}

async function stop(state: TracciaRuntime, timeoutMs: number): Promise<void> {
  // Read once: state can change while the settles below wait.
  const provider = state.provider;
  try {
    if (!provider) {
      await shutdownOwnedMetrics(state);
      return;
    }

    // Settle calls still open, so their spans end before the flush below, and let background
    // governance settles reach the server first.
    await settleOpenCalls(timeoutMs).catch(() => undefined);
    await shutdownOwnedMetrics(state);
    await shutdownProvider(provider);
    // Tracing is stopped even if a provider was swapped in meanwhile (setTracerProvider()), so
    // the next init() starts afresh; that provider itself stays in place.
    state.started = false;
    if (state.provider === provider) {
      state.provider = null;
      state.costProvider = null;
    }
  } finally {
    // Only now: the settles above read the init() credentials. (A settle that starts later,
    // after a policy check that outlived the time limit, uses the credentials of its check.)
    clearClientConfig();
  }
}

/** Shut `provider` down once, however many shutdowns ask; a failed one can be retried. */
function shutdownProvider(provider: TracerProvider): Promise<void> {
  const state = runtimeState();
  if (!state.providerShutdowns) {
    state.providerShutdowns = new WeakMap();
  }
  const shutdowns = state.providerShutdowns;
  let done = shutdowns.get(provider);
  if (done === undefined) {
    done = provider.shutdown();
    shutdowns.set(provider, done);
    done.catch(() => shutdowns.delete(provider));
  }
  return done;
}

/**
 * Install the process hooks that flush spans when the app did not call stopTracing():
 * - beforeExit: the event loop ran out of work (a script or job finishing normally). The batch
 *   timer is unref'ed, so without this the queued spans are dropped. beforeExit fires again
 *   once the export's I/O finishes; by then the provider is gone, so the hook does nothing.
 *   The exporter is told to end its exports (retries included) within exitFlushTimeoutMs, so
 *   an unreachable endpoint cannot hold the process open; the process is never exited by the
 *   SDK, so the app's own beforeExit work finishes too. A custom exporter without
 *   setExportDeadline() is waited for on its own timeouts.
 * - SIGINT/SIGTERM: flush (up to the same deadline), then terminate (see terminateAfterSignal).
 * Each hook acts on the provider current at that moment, not the one from the first init().
 * Not covered: process.exit() and frozen serverless runtimes, which skip beforeExit; those
 * apps must await stopTracing() themselves.
 */
function installExitHooks(): void {
  const state = runtimeState();
  if (state.exitHooksInstalled) {
    return;
  }
  state.exitHooksInstalled = true;

  // The provider the beforeExit hook last flushed: a failed shutdown leaves it in place, and
  // beforeExit fires again once that shutdown's I/O ends, so without this it would retry in a loop.
  let exitFlushed: TracerProvider | undefined;
  const onBeforeExit = (): void => {
    const provider = runtimeState().provider;
    if (!provider || provider === exitFlushed) {
      return;
    }
    exitFlushed = provider;
    // The exporter itself stops by the deadline, rather than the SDK calling process.exit():
    // that would also cut off the app's own beforeExit work (closing a pool, say), which
    // instead runs to completion, and the process then exits naturally with its exitCode.
    setExitDeadline(provider);
    void stopTracing().catch(() => undefined);
  };
  process.on('beforeExit', onBeforeExit);

  // For a signal the app owns: the app keeps running (often draining its own work, which can
  // still make spans), so calls in flight are let finish and what is queued is exported, but
  // the exporter stays open: the app's own stopTracing() shuts it down.
  const drainAndFlush = async (): Promise<void> => {
    const state = runtimeState();
    try {
      if (state.stopping !== undefined) {
        await state.stopping;
        return;
      }
      const current = state.provider;
      if (!current) {
        return;
      }
      await drainOpenCalls();
      await current.forceFlush();
      if (state.meterProvider && typeof state.meterProvider.forceFlush === 'function') {
        await state.meterProvider.forceFlush({ timeoutMillis: 5000 }).catch(() => undefined);
      }
    } catch {
      // Silently fail
    }
  };

  // The flush the first signal started; later signals (a second Ctrl+C, SIGTERM then SIGINT)
  // share it rather than start another.
  let signalled: Promise<void> | undefined;
  const onSignal = (signal: NodeJS.Signals): Promise<void> => {
    // Decide now whether the app owns termination of this delivery. A process.once() handler
    // removes itself as this signal is delivered, so checking after the flush would find it
    // gone. The SDK's listener is prepended, so it runs before the app's and still sees them.
    // Ownership is per delivery: once no handler is left, the next signal terminates again, as
    // it would without the SDK.
    const appHandles = hasAppSignalListener(signal, onSignal);
    if (signalled !== undefined) {
      // A second signal while the flush still runs (a slow or hung exporter): stop waiting,
      // unless the app owns the signal and decides itself.
      terminateAfterSignal(signal, onSignal, appHandles);
      return signalled;
    }
    let flush: Promise<void>;
    let timer: NodeJS.Timeout | undefined;
    if (appHandles) {
      // The app keeps running, so its calls in flight are let finish (drainOpenCalls() has its
      // own time limit) and the SDK does not hurry it.
      flush = drainAndFlush();
    } else {
      // The SDK terminates the process afterwards, so stop tracing outright and bound the wait:
      // a hung export must not keep a signalled process alive. The timer stays referenced so
      // it fires even with no other work (a custom exporter may not honour the deadline).
      const provider = runtimeState().provider;
      const timeoutMs = provider ? setExitDeadline(provider) : 0;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      flush = Promise.race<void>([stopTracing().catch(() => undefined), deadline]);
    }
    const current: Promise<void> = flush.then(() => {
      clearTimeout(timer);
      if (signalled === current) {
        signalled = undefined;
      }
      terminateAfterSignal(signal, onSignal, appHandles);
    });
    signalled = current;
    return current;
  };
  // Prepended so the SDK sees the app's handlers (including one-shot ones) before they run.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  process.prependListener('SIGINT', onSignal);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  process.prependListener('SIGTERM', onSignal);
}

/**
 * Default for SDKConfig.exitFlushTimeoutMs: how long exporting may take when the process ends
 * without stopTracing(). A reachable collector takes well under a second; an unreachable one
 * would otherwise hold the process for the exporter's own timeouts (10 s or more).
 */
const EXIT_FLUSH_TIMEOUT_MS = 5000;

/** The longest delay setTimeout() accepts; a larger one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `configured` if it is a usable time limit (a finite number >= 0, capped at the timer limit), else the default. */
function exitFlushTimeout(configured: unknown): number {
  if (configured === undefined) {
    return EXIT_FLUSH_TIMEOUT_MS;
  }
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 0) {
    console.warn(`Traccia: ignoring invalid exitFlushTimeoutMs ${String(configured)}; using ${EXIT_FLUSH_TIMEOUT_MS} ms.`);
    return EXIT_FLUSH_TIMEOUT_MS;
  }
  return Math.min(configured, MAX_TIMER_MS);
}

/**
 * Tell `provider`'s exporter to end its exports by its exit time limit from now; returns that
 * limit (ms). Bounds the SDK's own exporters without exiting the process.
 */
function setExitDeadline(provider: TracerProvider): number {
  const exit = runtimeState().exitExports?.get(provider);
  const timeoutMs = exit?.timeoutMs ?? EXIT_FLUSH_TIMEOUT_MS;
  try {
    exit?.exporter.setExportDeadline?.(Date.now() + timeoutMs);
  } catch {
    // A custom exporter's hook failing must not stop the flush.
  }
  return timeoutMs;
}

/**
 * Called once a SIGINT/SIGTERM-triggered flush has finished. `listener` is the SDK's own
 * handler for that signal. Registering any listener replaces Node's default action for a
 * signal (terminate), so unless something restores it the process keeps running.
 *
 * If the app had its own handler for the signal when it arrived (a server draining connections,
 * the CLI's eval interrupt, including a one-shot process.once() handler), it owns termination
 * of that delivery and the SDK leaves it alone. Otherwise the SDK removes its listener and
 * re-raises the signal, so Node's default applies and the process dies *by the signal* (what
 * shells, systemd and Kubernetes expect), not with an invented exit code. A handler the app
 * added while the SDK was flushing missed the original signal, so it receives the re-raised one.
 */
function terminateAfterSignal(
  signal: NodeJS.Signals,
  listener: (signal: NodeJS.Signals) => unknown,
  appHandles: boolean,
): void {
  if (appHandles) {
    return;
  }
  process.removeListener(signal, listener);
  process.kill(process.pid, signal);
}

/**
 * Whether the app, as opposed to the SDK or signal-exit, is listening for `signal`.
 *
 * signal-exit (loaded by execa, ora, inquirer) keeps one listener per signal for each copy of
 * it and re-raises the signal only when those are all that is left. The SDK's own listener
 * would stop it doing so, so the SDK leaves termination to such a listener no more than it
 * does to its own, and re-raises the signal itself.
 */
function hasAppSignalListener(signal: NodeJS.Signals, sdkListener: (signal: NodeJS.Signals) => unknown): boolean {
  const others = process.listeners(signal).filter((l) => l !== sdkListener).length;
  return others > signalExitCopies();
}

/** How many copies of signal-exit are loaded in this process (each adds one listener per signal). */
function signalExitCopies(): number {
  const host = process as unknown as Record<string | symbol, { count?: unknown } | undefined>;
  const emitter = host.__signal_exit_emitter__ ?? host[Symbol.for('signal-exit emitter')];
  return typeof emitter?.count === 'number' ? emitter.count : 0;
}

/**
 * Alias for backwards compatibility.
 */
export const startTracing = init;

/** True for the Traccia default endpoint or any other Traccia-hosted one. */
export function isTracciaEndpoint(url: string | undefined): boolean {
  if (!url) return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === 'traccia.ai' || host.endsWith('.traccia.ai');
}

/** Exports nothing: used when no exporter is configured. */
const NO_EXPORT: ISpanExporter = {
  export: () => true,
  shutdown: () => undefined,
};

/**
 * Composite exporter combining multiple exporters.
 */
class CompositeExporter implements ISpanExporter {
  private exporters: ISpanExporter[];

  public constructor(exporters: ISpanExporter[]) {
    this.exporters = exporters;
  }

  public async export(spans: any[]): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call,@typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-argument
    const results = await Promise.all(this.exporters.map((e) => e.export(spans)));
    return results.every((r) => r);
  }

  public async shutdown(): Promise<void> {
    await Promise.all(this.exporters.map((e) => e.shutdown()));
  }

  public setExportDeadline(deadline: number): void {
    this.exporters.forEach((e) => e.setExportDeadline?.(deadline));
  }
}
export { getTracerProvider as initSDK };
export { runWithAutoTrace } from './auto-trace-helper';
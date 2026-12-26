import type { Span as OTelSpan } from '@opentelemetry/api';

/**
 * Core types and interfaces for the tracing SDK.
 */

/**
 * Span status enumeration.
 */
export enum SpanStatus {
  UNSET = 0,
  OK = 1,
  ERROR = 2,
}

/**
 * Span context carries trace and span identification across process boundaries.
 */
export interface ISpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  traceState?: string;
}

/**
 * Span event for capturing events during span execution.
 */
export interface SpanEvent {
  name: string;
  timestamp: number;
  attributes?: Record<string, unknown>;
}

/**
 * Span interface for creating and ending spans.
 */
export interface ISpan {
  context: ISpanContext;
  name: string;
  parentSpanId?: string;
  attributes: Record<string, unknown>;
  events: SpanEvent[];
  status: SpanStatus;
  statusDescription?: string;
  startTimeNs: number;
  endTimeNs?: number;
  durationNs: number | undefined;

  setAttribute(key: string, value: unknown): void;
  addEvent(name: string, attributes?: Record<string, unknown>): void;
  /** End the span, at `endTimeNs` (epoch nanoseconds) when given, else now. */
  end(endTimeNs?: number): void;
  recordException(error: Error, attributes?: Record<string, unknown>): void;
  isRecording(): boolean;
  otelSpan?: OTelSpan;
  isRemoteParent?: boolean;
  isLocalRoot?: boolean;
  localRootSpanId?: string;
}

/**
 * Tracer for creating and managing spans.
 */
export interface ITracer {
  startSpan(
    name: string,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
      parentContext?: ISpanContext | null;
      trustRemoteSampling?: boolean;
      /** Start time in epoch nanoseconds; now if omitted. */
      startTimeNs?: number;
    }
  ): ISpan;

  startActiveSpan<T = unknown>(
    name: string,
    fn: (span: ISpan) => Promise<T> | T,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
      parentContext?: ISpanContext | null;
      trustRemoteSampling?: boolean;
    }
  ): Promise<T> | T;
}

/**
 * Span processor for handling spans at various lifecycle points.
 */
export interface ISpanProcessor {
  onStart?(span: ISpan): void;
  onEnd(span: ISpan): void;
  /**
   * Optional. A model call that has no span of its own (one the Traccia gateway records) was
   * made in `span`; `attributes` are the ones its span would have had.
   */
  observeModelCall?(attributes: Record<string, unknown>, span: ISpan): void;
  shutdown(): Promise<void> | void;
  forceFlush(timeout?: number): Promise<void> | void;
}

/**
 * Span exporter for sending spans to a backend.
 */
export interface ISpanExporter {
  export(spans: ISpan[]): Promise<boolean> | boolean;
  shutdown(): Promise<void> | void;
  /**
   * Optional. Called when the process is exiting without stopTracing(): finish or give up
   * every export (and its retries) by `deadline` (epoch ms), releasing its sockets and timers,
   * so a stuck export cannot hold the process open. The SDK's own exporters implement it; a
   * custom exporter without it is waited for on its own timeouts.
   */
  setExportDeadline?(deadline: number): void;
}

/**
 * Resource attributes describing the service.
 */
export interface Resource {
  [key: string]: string | number | boolean;
}

/**
 * Tracer provider for managing tracers and processors.
 */
export interface ITracerProvider {
  getTracer(name: string, version?: string): ITracer;
  addSpanProcessor(processor: ISpanProcessor): void;
  removeSpanProcessor(processor: ISpanProcessor): void;
  forceFlush(timeout?: number): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Configuration for the SDK initialization.
 */
export interface SDKConfig {
  apiKey?: string;
  endpoint?: string;
  sampleRate?: number;
  maxQueueSize?: number;
  maxExportBatchSize?: number;
  scheduleDelayMs?: number;
  /** Rate limit on exported spans; spans over it are dropped. Unset or 0: no limit. Also `TRACCIA_MAX_SPANS_PER_SECOND`. */
  maxSpansPerSecond?: number;
  /** How long a span over the rate limit waits for capacity before it is dropped (default 100). Also `TRACCIA_MAX_BLOCK_MS`. */
  maxBlockMs?: number;
  enableConsoleExporter?: boolean;
  enableFileExporter?: boolean;
  fileExporterPath?: string;
  resetTraceFile?: boolean;
  /**
   * How long exporting may take when the process ends without stopTracing() (natural exit, or
   * a SIGINT/SIGTERM the app does not handle), in ms. Default 5000. The app's own exit work is
   * never cut short by it.
   */
  exitFlushTimeoutMs?: number;
  useOtlp?: boolean;
  enableTokenCounting?: boolean;
  enableCostTracking?: boolean;
  enableSpanLogging?: boolean;
  guardrailHeuristics?: boolean;
  redactPii?: boolean;
  pricingOverride?: Record<string, Record<string, number>>;
  sessionId?: string;
  userId?: string;
  tenantId?: string;
  projectId?: string;
  debug?: boolean;
  attrTruncationLimit?: number;
  loadEnv?: boolean;
  autoInstrument?: boolean;
  toolInclude?: string[];
  maxToolSpans?: number;
  maxSpanDepth?: number;
  resource?: Resource;
  exporter?: ISpanExporter;
  compliance?: { frameworks?: string[]; risk_tier?: string };
  enableMetrics?: boolean;
  metricsEndpoint?: string;
  metricsSampleRate?: number;
  serviceRole?: 'agent' | 'orchestrator';
  /** Advanced: override agent status check URL ({agent_id} placeholder). */
  statusCheckEndpoint?: string;
  /** Advanced: override agent block telemetry URL ({agent_id} placeholder). */
  postBlockEndpoint?: string;
  /** Advanced: policy status cache TTL in seconds (default 60). */
  statusCacheTtlSeconds?: number;
  /**
   * Overrides your Traccia setting for what govern() policy checks do when Traccia
   * gives no answer: 'open' allows, 'closed' blocks. Default: follow the setting
   * (Settings -> Policy Enforcement), else block. Never overrides a rejected API
   * key, a block, a deny or a configuration error.
   */
  policyFailMode?: 'open' | 'closed';
  /**
   * Check every fetch() an agent sends inside govern(), and each redirect hop,
   * against your policies before it is sent, so an Environment Boundary policy can
   * stop an agent outside production from calling a production URL. Default off;
   * also TRACCIA_CHECK_OUTBOUND_HTTP=1.
   */
  checkOutboundHttp?: boolean;
  /**
   * URL of a self-hosted Traccia gateway. OpenAI chat and Anthropic messages calls to
   * it, or to https://gateway.traccia.ai, are recorded and policy-checked by the
   * gateway, not the SDK, which adds trace context so the gateway's span joins this
   * trace. Also TRACCIA_GATEWAY_URL.
   */
  gatewayUrl?: string;
  /** Client cache TTL for loadPrompt in seconds (default 60). */
  promptCacheTtlS?: number;
  /**
   * Advanced: host for prompt-runtime fetch when it differs from the traces endpoint.
   * Hosted Traccia (`https://api.traccia.ai`) does not need this.
   */
  promptApiBase?: string;
  /** Agent id for cost attribution and policy checks. Also `TRACCIA_AGENT_ID`. */
  agentId?: string;
  agentName?: string;
  env?: string;
}

/**
 * Sampling result for span sampling decisions.
 */
export interface SamplingResult {
  sampled: boolean;
}

/**
 * Sampler interface for making sampling decisions.
 */
export interface ISampler {
  shouldSample(): SamplingResult;
}

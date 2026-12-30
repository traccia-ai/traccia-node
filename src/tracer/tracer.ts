/**
 * Tracer implementation for creating and managing spans.
 */

import {
  trace,
  Tracer as OTelTracer,
  context as otelContext,
  SpanOptions as OTelSpanOptions,
  ROOT_CONTEXT,
  createTraceState,
} from '@opentelemetry/api';
import { ITracer, ISpan, ISpanContext } from '../types';
import { Span, isValidTimeNs, nsToHrTime } from './span';
import {
  runWithSpanAsync,
  getCurrentSpan,
  getLocalRequestState,
  getOtelContextForSpan,
  hasActiveContext,
} from '../context/context';
import { IGNORE_REMOTE_SAMPLING_KEY } from '../processor/sampler';
import { TracerProvider } from './provider';
import { getConfig } from '../config/runtime-config';

/**
 * The span's attributes with session.id and user.id from the runtime config added.
 * Read at span start, so setSessionId()/setUserId() after init() reach later spans;
 * ids the caller passed win. The caller's object is never modified.
 */
function withRuntimeIdentity(attributes?: Record<string, unknown>): Record<string, unknown> | undefined {
  const { sessionId, userId } = getConfig();
  if (!sessionId && !userId) return attributes;
  return {
    ...(sessionId ? { 'session.id': sessionId } : {}),
    ...(userId ? { 'user.id': userId } : {}),
    ...attributes,
  };
}

/**
 * Tracer for creating and managing spans.
 */
export class Tracer implements ITracer {
  private provider: TracerProvider;
  private otelTracer: OTelTracer;

  public constructor(provider: TracerProvider, instrumentationScope: string) {
    this.provider = provider;
    // OTel tracer from this provider's own OTel provider, so its sampler
    // applies even when another global OTel provider is registered.
    this.otelTracer = provider.getOtelTracerProvider().getTracer(instrumentationScope);
  }

  /**
   * Start a new span.
   */
  public startSpan(
    name: string,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
      parentContext?: ISpanContext | null;
      trustRemoteSampling?: boolean;
      /** Start time in epoch nanoseconds, for work that began earlier (e.g. framework callbacks); now if omitted. */
      startTimeNs?: number;
    }
  ): ISpan {
    let activeContext = otelContext.active();
    let isRemoteParent = false;
    let isLocalRoot = false;
    let localRootSpanId: string | undefined;

    if (options?.parentContext) {
      // Create a remote span context and set it as active
      isRemoteParent = true;
      isLocalRoot = true;
      const traceState = options.parentContext.traceState
        ? (typeof options.parentContext.traceState === 'string'
            ? createTraceState(options.parentContext.traceState)
            : options.parentContext.traceState)
        : undefined;

      activeContext = trace.setSpanContext(activeContext, {
        traceId: options.parentContext.traceId,
        spanId: options.parentContext.spanId,
        traceFlags: options.parentContext.traceFlags ?? 1,
        traceState,
        isRemote: true,
      });
    } else if (options?.parent) {
      activeContext = getOtelContextForSpan(options.parent);
      localRootSpanId = options.parent.localRootSpanId || (options.parent.isLocalRoot ? options.parent.context.spanId : undefined);
    } else if (options?.parent === null) {
      // Explicitly detach from current active span context
      activeContext = ROOT_CONTEXT;
      isLocalRoot = true;
    } else {
      const currentSpan = getCurrentSpan();
      const activeSpanContext = trace.getSpanContext(activeContext);
      const reqState = getLocalRequestState();

      if (currentSpan) {
        const otelDivergedFromTraccia = Boolean(
          activeSpanContext &&
          reqState?.expectedOtelSpanId &&
          activeSpanContext.spanId !== reqState.expectedOtelSpanId
        );

        if (otelDivergedFromTraccia) {
          // A native OTel span became active inside a Traccia span: use it as the implicit parent
          // while preserving Traccia's local request root ID.
          localRootSpanId = reqState?.localRootSpanId;
          if (activeSpanContext?.isRemote && !localRootSpanId) {
            isRemoteParent = true;
          }
          if (!localRootSpanId) {
            isLocalRoot = true;
          }
        } else {
          activeContext = getOtelContextForSpan(currentSpan);
          localRootSpanId =
            currentSpan.localRootSpanId ||
            (currentSpan.isLocalRoot ? currentSpan.context.spanId : undefined) ||
            reqState?.localRootSpanId;
        }
      } else if (hasActiveContext()) {
        activeContext = ROOT_CONTEXT;
        isLocalRoot = true;
      } else {
        if (activeSpanContext?.isRemote) {
          isRemoteParent = true;
        }
        isLocalRoot = true;
      }
    }

    const requestedStartNs = options?.startTimeNs;
    const startTimeNs = isValidTimeNs(requestedStartNs) ? requestedStartNs : undefined;
    const attributes = withRuntimeIdentity(options?.attributes);
    const otelOptions: OTelSpanOptions = {
      attributes: attributes as OTelSpanOptions['attributes'],
    };
    if (startTimeNs !== undefined) {
      otelOptions.startTime = nsToHrTime(startTimeNs);
    }

    const samplerContext =
      options?.trustRemoteSampling === false
        ? activeContext.setValue(IGNORE_REMOTE_SAMPLING_KEY, true)
        : activeContext;

    const otelSpan = this.otelTracer.startSpan(name, otelOptions, samplerContext);
    const parentSpanId = trace.getSpanContext(activeContext)?.spanId;
    if (parentSpanId === undefined) {
      isLocalRoot = true;
    }

    const span = new Span(
      name,
      otelSpan,
      this.provider,
      parentSpanId,
      attributes,
      isRemoteParent,
      isLocalRoot,
      localRootSpanId,
      startTimeNs
    );
    this.provider.notifySpanStart(span);
    return span;
  }

  /**
   * Start an active span and run a function within it.
   */
  public async startActiveSpan<T = unknown>(
    name: string,
    fn: (span: ISpan) => Promise<T> | T,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
      parentContext?: ISpanContext | null;
      trustRemoteSampling?: boolean;
    }
  ): Promise<T> {
    const span = this.startSpan(name, options);

    try {
      const result = await runWithSpanAsync(span, async () => {
        return await Promise.resolve(fn(span));
      });
      return result;
    } catch (error) {
      if (error instanceof Error) {
        span.recordException(error);
      }
      throw error;
    } finally {
      span.end();
    }
  }
}

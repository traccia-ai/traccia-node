/**
 * Tracer implementation for creating and managing spans.
 */

import { trace, Tracer as OTelTracer, context as otelContext, SpanOptions as OTelSpanOptions, ROOT_CONTEXT } from '@opentelemetry/api';
import { ITracer, ISpan, ISpanContext } from '../types';
import { Span } from './span';
import { runWithSpanAsync, getCurrentSpan } from '../context/context';
import { TracerProvider } from './provider';

/**
 * Tracer for creating and managing spans.
 */
export class Tracer implements ITracer {
  private provider: TracerProvider;
  private otelTracer: OTelTracer;

  constructor(provider: TracerProvider, instrumentationScope: string) {
    this.provider = provider;
    // OTel tracer from this provider's own OTel provider, so its sampler
    // applies even when another global OTel provider is registered.
    this.otelTracer = provider.getOtelTracerProvider().getTracer(instrumentationScope);
  }

  /**
   * Start a new span.
   */
  startSpan(
    name: string,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
      parentContext?: ISpanContext | null;
    }
  ): ISpan {
    let activeContext = otelContext.active();
    let isLocalRoot = false;
    let localRootSpanId: string | undefined;

    if (options?.parentContext) {
      // Create a remote span context and set it as active
      isLocalRoot = true;
      activeContext = trace.setSpanContext(activeContext, {
        traceId: options.parentContext.traceId,
        spanId: options.parentContext.spanId,
        traceFlags: options.parentContext.traceFlags ?? 1,
        isRemote: true
      });
    } else if (options?.parent) {
      localRootSpanId =
        options.parent.localRootSpanId ||
        (options.parent.isLocalRoot ? options.parent.context.spanId : undefined);
      activeContext = trace.setSpanContext(activeContext, {
        traceId: options.parent.context.traceId,
        spanId: options.parent.context.spanId,
        traceFlags: options.parent.context.traceFlags ?? 1,
        isRemote: Boolean(options.parent.context.isRemote)
      });
    } else if (options?.parent === null) {
      // Explicitly detach from current active span context
      activeContext = ROOT_CONTEXT;
      isLocalRoot = true;
    } else {
      // Automatically pull parent from Traccia context if available
      const currentSpan = getCurrentSpan();
      if (currentSpan) {
        localRootSpanId =
          currentSpan.localRootSpanId ||
          (currentSpan.isLocalRoot ? currentSpan.context.spanId : undefined);
        activeContext = trace.setSpanContext(activeContext, {
          traceId: currentSpan.context.traceId,
          spanId: currentSpan.context.spanId,
          traceFlags: currentSpan.context.traceFlags ?? 1,
          isRemote: false
        });
      } else {
        isLocalRoot = true;
      }
    }

    const otelOptions: OTelSpanOptions = {
      attributes: options?.attributes as OTelSpanOptions['attributes'],
    };

    const otelSpan = this.otelTracer.startSpan(name, otelOptions, activeContext);
    const parentContext = trace.getSpanContext(activeContext);
    const parentSpanId = parentContext?.spanId;
    const isRemoteParent = Boolean(parentContext?.isRemote);
    if (parentSpanId === undefined) {
      isLocalRoot = true;
    }
    const parentSpanCtx: ISpanContext | undefined = parentContext
      ? {
          traceId: parentContext.traceId,
          spanId: parentContext.spanId,
          traceFlags: parentContext.traceFlags,
          traceState: parentContext.traceState?.serialize(),
          isRemote: parentContext.isRemote,
        }
      : undefined;

    return new Span(
      name,
      otelSpan,
      this.provider,
      parentSpanId,
      options?.attributes,
      parentSpanCtx,
      isRemoteParent,
      isLocalRoot,
      localRootSpanId,
    );
  }

  /**
   * Start an active span and run a function within it.
   */
  async startActiveSpan<T = unknown>(
    name: string,
    fn: (span: ISpan) => Promise<T> | T,
    options?: {
      attributes?: Record<string, unknown>;
      parent?: ISpan | null;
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

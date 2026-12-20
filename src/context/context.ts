/**
 * Context management for spans using async local storage.
 */

import { AsyncLocalStorage } from 'async_hooks';
import {
  context as otelContext,
  createContextKey,
  trace,
  createTraceState,
  Context,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { ISpan } from '../types';

export { AsyncLocalStorageContextManager };

interface SpanContext {
  span?: ISpan;
}

export interface LocalRequestState {
  localRootSpanId?: string;
  expectedOtelSpanId?: string;
}

const CONTEXT_KEY = Symbol.for('traccia.spanContext');
const LOCAL_REQUEST_KEY = Symbol.for('traccia.localRequestContext');
const OTEL_PROBE_KEY = createContextKey('traccia.contextManagerProbe');

/** One process shares the active span across the CLI bundle and the public SDK. */
function spanContext(): AsyncLocalStorage<SpanContext> {
  const host = globalThis as typeof globalThis & { [CONTEXT_KEY]?: AsyncLocalStorage<SpanContext> };
  if (!host[CONTEXT_KEY]) host[CONTEXT_KEY] = new AsyncLocalStorage();
  return host[CONTEXT_KEY];
}

/** Keeps Traccia's local request root ID separate from the active OTel span. */
function localRequestContext(): AsyncLocalStorage<LocalRequestState> {
  const host = globalThis as typeof globalThis & { [LOCAL_REQUEST_KEY]?: AsyncLocalStorage<LocalRequestState> };
  if (!host[LOCAL_REQUEST_KEY]) host[LOCAL_REQUEST_KEY] = new AsyncLocalStorage();
  return host[LOCAL_REQUEST_KEY];
}

function resolveLocalRootId(span?: ISpan): string | undefined {
  if (!span) return undefined;
  return span.localRootSpanId || (span.isLocalRoot ? span.context?.spanId : undefined);
}

/**
 * Returns true if an OpenTelemetry global context manager is already active.
 */
function hasRegisteredOtelContextManager(): boolean {
  try {
    const probed = otelContext.active().setValue(OTEL_PROBE_KEY, true);
    return otelContext.with(probed, () => otelContext.active().getValue(OTEL_PROBE_KEY) === true);
  } catch {
    return false;
  }
}

/**
 * Register a default AsyncLocalStorageContextManager only when the application
 * has not already installed its own OpenTelemetry context manager.
 */
export function ensureOtelContextManager(): boolean {
  if (hasRegisteredOtelContextManager()) {
    return false;
  }
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  const registered = otelContext.setGlobalContextManager(contextManager);
  if (!registered) {
    contextManager.disable();
  }
  return registered;
}

/**
 * Get Traccia's current local request state (local root ID and expected OTel span ID).
 */
export function getLocalRequestState(): LocalRequestState | undefined {
  return localRequestContext().getStore();
}

/**
 * Get the corresponding OpenTelemetry context for a Traccia span.
 */
export function getOtelContextForSpan(span?: ISpan): Context {
  if (!span) {
    return otelContext.active();
  }

  if (span.otelSpan) {
    return trace.setSpan(otelContext.active(), span.otelSpan);
  }

  if (span.context) {
    const traceState = span.context.traceState
      ? (typeof span.context.traceState === 'string'
          ? createTraceState(span.context.traceState)
          : span.context.traceState)
      : undefined;

    return trace.setSpanContext(otelContext.active(), {
      traceId: span.context.traceId,
      spanId: span.context.spanId,
      traceFlags: span.context.traceFlags ?? 1,
      traceState,
    });
  }

  return otelContext.active();
}

/**
 * Get the current span from context.
 */
export function getCurrentSpan(): ISpan | undefined {
  const ctx = spanContext().getStore();
  return ctx?.span;
}

/**
 * Check whether an active Traccia context store exists.
 */
export function hasActiveContext(): boolean {
  return spanContext().getStore() !== undefined;
}

/**
 * Set the current span in context.
 */
export function setCurrentSpan(span: ISpan | undefined): void {
  const ctx = spanContext().getStore() || {};
  ctx.span = span;
  spanContext().enterWith(ctx);

  if (span) {
    const localRootSpanId = resolveLocalRootId(span) ?? localRequestContext().getStore()?.localRootSpanId;
    const expectedOtelSpanId = trace.getSpanContext(otelContext.active())?.spanId;
    localRequestContext().enterWith({ localRootSpanId, expectedOtelSpanId });
  } else {
    localRequestContext().enterWith({});
  }
}

/**
 * Run a function with a specific span as the current span.
 */
export function runWithSpan<T>(span: ISpan, fn: () => T): T {
  const otelCtx = getOtelContextForSpan(span);
  const localRootSpanId = resolveLocalRootId(span) ?? localRequestContext().getStore()?.localRootSpanId;
  const expectedOtelSpanId = span?.context?.spanId ?? trace.getSpanContext(otelCtx)?.spanId;
  return otelContext.with(otelCtx, () =>
    localRequestContext().run({ localRootSpanId, expectedOtelSpanId }, () =>
      spanContext().run({ span }, fn)
    )
  );
}

/**
 * Run a function with a specific span as the current span (async).
 */
export function runWithSpanAsync<T>(span: ISpan, fn: () => Promise<T>): Promise<T> {
  const otelCtx = getOtelContextForSpan(span);
  const localRootSpanId = resolveLocalRootId(span) ?? localRequestContext().getStore()?.localRootSpanId;
  const expectedOtelSpanId = span?.context?.spanId ?? trace.getSpanContext(otelCtx)?.spanId;
  return otelContext.with(otelCtx, () =>
    localRequestContext().run({ localRootSpanId, expectedOtelSpanId }, () =>
      spanContext().run({ span }, fn)
    )
  );
}

/**
 * Get the current context store.
 */
export function getContext(): SpanContext {
  return spanContext().getStore() || {};
}

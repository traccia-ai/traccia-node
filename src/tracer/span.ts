/**
 * Span implementation wrapping OpenTelemetry.
 */

import { Span as OTelSpan, SpanStatusCode } from '@opentelemetry/api';
import type { AttributeValue, Attributes, HrTime } from '@opentelemetry/api';
import { ISpan, SpanStatus, SpanEvent, ISpanContext } from '../types';
import type { TracerProvider } from './provider';
import { forgetTrace, spanLocalRootId } from '../governance/evidence';

/** True for a usable epoch-nanosecond timestamp. */
export function isValidTimeNs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Epoch nanoseconds -> OTel [seconds, nanos]. */
export function nsToHrTime(ns: number): HrTime {
  const seconds = Math.floor(ns / 1e9);
  return [seconds, Math.round(ns - seconds * 1e9)];
}

function nowNs(): number {
  return Math.floor((performance.timeOrigin + performance.now()) * 1_000_000);
}

/**
 * Span implementation representing a unit of work.
 */
export class Span implements ISpan {
  public attributes: Record<string, unknown> = {};
  public events: SpanEvent[] = [];
  public status: SpanStatus = SpanStatus.UNSET;
  public statusDescription?: string;
  public startTimeNs: number;
  public endTimeNs?: number;
  public name: string;
  public parentSpanId?: string;
  public otelSpan: OTelSpan;
  public parentSpanContext?: ISpanContext;
  public isRemoteParent: boolean;
  public isLocalRoot: boolean;
  public localRootSpanId?: string;

  private provider?: TracerProvider;
  private ended = false;
  /** The start was given, not read from the clock OpenTelemetry would use. */
  private explicitStart = false;

  public constructor(
    name: string,
    otelSpan: OTelSpan,
    provider?: TracerProvider,
    parentSpanId?: string,
    attributes?: Record<string, unknown>,
    isRemoteParent: boolean = false,
    isLocalRoot?: boolean,
    localRootSpanId?: string,
    startTimeNs?: number
  ) {
    this.name = name;
    this.otelSpan = otelSpan;
    this.provider = provider;
    this.parentSpanId = parentSpanId;
    this.attributes = attributes ? { ...attributes } : {};
    if (isValidTimeNs(startTimeNs)) {
      this.explicitStart = true;
      this.startTimeNs = startTimeNs;
    } else {
      this.startTimeNs = nowNs();
    }
    this.isRemoteParent = isRemoteParent;
    this.isLocalRoot = isLocalRoot ?? (parentSpanId === undefined || isRemoteParent);
    this.localRootSpanId = localRootSpanId ?? (this.isLocalRoot ? otelSpan.spanContext().spanId : undefined);
  }

  get context(): ISpanContext {
    const ctx = this.otelSpan.spanContext();
    return {
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      traceFlags: ctx.traceFlags,
      traceState: ctx.traceState?.serialize() || undefined,
      isRemote: ctx.isRemote,
    };
  }

  /**
   * Get the duration in nanoseconds.
   */
  get durationNs(): number | undefined {
    if (this.endTimeNs === undefined) {
      return undefined;
    }
    return this.endTimeNs - this.startTimeNs;
  }

  /**
   * Set an attribute on the span.
   */
  setAttribute(key: string, value: unknown): void {
    if (this.ended) return;
    this.attributes[key] = value;
    this.otelSpan.setAttribute(key, value as AttributeValue);
  }

  /**
   * Add an event to the span.
   *
   * Events are buffered and flushed to OTel in end(), after enrichment
   * processors (e.g. redaction) have had a chance to rewrite them.
   */
  addEvent(name: string, attributes?: Record<string, unknown>): void {
    if (this.ended) return;
    this.events.push({
      name,
      timestamp: Math.floor((performance.timeOrigin + performance.now()) * 1_000_000),
      attributes: attributes ? { ...attributes } : {},
    });
  }

  /**
   * Record an exception on the span (buffered like addEvent).
   */
  recordException(error: Error, attributes?: Record<string, unknown>): void {
    if (this.ended) return;
    this.status = SpanStatus.ERROR;
    this.statusDescription = error?.message;
    this.addEvent('exception', {
      'exception.type': error?.name,
      'exception.message': error?.message,
      'exception.stacktrace': error?.stack,
      ...attributes,
    });
  }

  /**
   * End the span.
   *
   * Enrichment processors run before the span is marked ended so they can still
   * call setAttribute (Python parity). Export processors in the same list see
   * the enriched attributes. After this returns, the span is immutable.
   *
   * @param endTimeNs End time in epoch nanoseconds, for work that finished earlier
   *   (e.g. a framework callback delivered late); now if omitted. Never before the start.
   */
  end(endTimeNs?: number): void {
    if (this.ended) return;
    const explicitEnd = isValidTimeNs(endTimeNs);
    this.endTimeNs = Math.max(explicitEnd ? endTimeNs : nowNs(), this.startTimeNs);

    if (this.provider) {
      this.provider.notifySpanEnd(this);
    }

    this.ended = true;
    this.flushToOtel();
    // OpenTelemetry gets the same end Traccia records whenever either end was given;
    // left to itself it reads its own clock, which can disagree after a clock change.
    this.otelSpan.end(explicitEnd || this.explicitStart ? nsToHrTime(this.endTimeNs) : undefined);

    // The run is over once its local root span ends; drop its policy evidence.
    if (this.isLocalRoot) {
      forgetTrace(this.context?.traceId, spanLocalRootId(this));
    }
  }

  private flushToOtel(): void {
    for (const event of this.events) {
      const attrs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(event.attributes ?? {})) {
        if (v !== undefined && v !== null) attrs[k] = v;
      }
      // SpanEvent.timestamp is epoch ns; OTel accepts [seconds, nanos]
      const ns = event.timestamp;
      const time: [number, number] = [Math.floor(ns / 1e9), Math.floor(ns % 1e9)];
      this.otelSpan.addEvent(event.name, attrs as Attributes, time);
    }
    if (this.status === SpanStatus.ERROR) {
      this.otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: this.statusDescription });
    }
  }

  /**
   * Check if the span is still recording.
   */
  isRecording(): boolean {
    // Return true if not ended to support testing without a global OTel provider
    return !this.ended;
  }
}

/**
 * Span processor that detects guardrails from span attributes and writes
 * findings directly onto spans so they flow through the OTel export pipeline.
 * 
 * Per-span findings are written as attributes on each span that produces them.
 * The aggregated summary (detected, missing, capabilities) is written onto the
 * local root span when it ends -- by that point all child spans have already
 * been processed, so the full picture is available.
 * 
 * State is scoped by trace ID and local request root ID, finalized entries are
 * cleared immediately, and active/grace state is bounded by size, TTL, and per-trace caps.
 */

import { ISpan, ISpanProcessor } from "../types";
import {
  GuardrailFindingWithMeta,
  evaluateRun,
} from "../guardrails";
import { detectAll } from "../guardrails/detectors";

export interface GuardrailDetectorOptions {
  heuristicsEnabled?: boolean;
  /** Maximum number of active/finalized trace entries kept in memory (default: 10000). */
  maxTraces?: number;
  /** Time limit in milliseconds for retaining incomplete or finalized trace entries (default: 1 hour). */
  traceTtlMs?: number;
  /** Maximum number of spans retained per active trace (default: 500). */
  maxSpansPerTrace?: number;
  /** Maximum number of findings retained per active trace (default: 500). */
  maxFindingsPerTrace?: number;
}

function isLocalRootSpan(span: ISpan): boolean {
  if (span.isLocalRoot !== undefined) {
    return Boolean(span.isLocalRoot);
  }
  const parentSpanId = span.parentSpanId ?? (span as unknown as { parent_span_id?: string }).parent_span_id;
  if (!parentSpanId) {
    return true;
  }
  return Boolean(
    span.isRemoteParent ??
    span.parentSpanContext?.isRemote ??
    (span as unknown as { otelSpan?: { parentSpanContext?: { isRemote?: boolean } } }).otelSpan?.parentSpanContext?.isRemote ??
    (span as unknown as { parentContext?: { isRemote?: boolean } }).parentContext?.isRemote
  );
}

interface TraceState {
  spanAttrs: Record<string, unknown>[];
  spanIds: (string | null)[];
  findings: GuardrailFindingWithMeta[];
  updatedAt: number;
  truncated: boolean;
}

export class GuardrailDetectorProcessor implements ISpanProcessor {
  private static readonly DEFAULT_MAX_TRACES = 10000;
  private static readonly DEFAULT_TRACE_TTL_MS = 60 * 60 * 1000;
  private static readonly DEFAULT_MAX_SPANS_PER_TRACE = 500;
  private static readonly DEFAULT_MAX_FINDINGS_PER_TRACE = 500;

  private heuristicsEnabled: boolean;
  private maxTraces: number;
  private traceTtlMs: number;
  private maxSpansPerTrace: number;
  private maxFindingsPerTrace: number;
  private traces: Map<string, TraceState> = new Map();
  private finalizedTraces: Map<string, number> = new Map();

  public constructor(options?: GuardrailDetectorOptions) {
    this.heuristicsEnabled = options?.heuristicsEnabled ?? true;
    this.maxTraces = options?.maxTraces ?? GuardrailDetectorProcessor.DEFAULT_MAX_TRACES;
    this.traceTtlMs = options?.traceTtlMs ?? GuardrailDetectorProcessor.DEFAULT_TRACE_TTL_MS;
    this.maxSpansPerTrace = Math.max(
      0,
      options?.maxSpansPerTrace ?? GuardrailDetectorProcessor.DEFAULT_MAX_SPANS_PER_TRACE,
    );
    this.maxFindingsPerTrace = Math.max(
      0,
      options?.maxFindingsPerTrace ?? GuardrailDetectorProcessor.DEFAULT_MAX_FINDINGS_PER_TRACE,
    );
  }

  /**
   * Return number of active in-flight trace entries currently in memory.
   */
  public getTraceCount(): number {
    this.pruneExpired(Date.now());
    return this.traces.size;
  }

  /**
   * Return number of recently finalized grace-period entries currently in memory.
   */
  public getFinalizedCount(): number {
    this.pruneExpired(Date.now());
    return this.finalizedTraces.size;
  }

  /**
   * Return counts of spans and findings currently retained for an active trace scope.
   */
  public getRetainedCounts(traceId: string, localRootSpanId?: string): { spans: number; findings: number } {
    const scopeKey = localRootSpanId ? `${traceId}:${localRootSpanId}` : traceId;
    const state = this.traces.get(scopeKey);
    return state ? { spans: state.spanAttrs.length, findings: state.findings.length } : { spans: 0, findings: 0 };
  }
  public onEnd(span: ISpan): void {
    try {
      const attrs = span.attributes;
      const spanId = span.context.spanId;
      const traceId = span.context.traceId;

      if (!traceId) {
        return;
      }

      const findings = detectAll(
        attrs,
        traceId,
        spanId,
        this.heuristicsEnabled,
      );

      if (findings.length > 0) {
        span.setAttribute("guardrail.finding.count", findings.length);
        try {
          span.setAttribute("guardrail.findings", JSON.stringify(findings.map((f) => ({
            ...f,
            id: f.id,
            status: f.status,
          }))));
        } catch {
          // Serialization failure ignored
        }
      }

      const now = Date.now();
      this.pruneExpired(now);

      const isRoot = isLocalRootSpan(span);
      const scopeKey = span.localRootSpanId ? `${traceId}:${span.localRootSpanId}` : traceId;

      // If the local root already finalized (and may have been exported), keep late findings
      // on this child span without recreating retained trace state or mutating the old root.
      if (!isRoot && this.finalizedTraces.has(scopeKey)) {
        return;
      }

      let state = this.traces.get(scopeKey);
      if (!state) {
        this.evictIfFull(this.traces, this.maxTraces);
        state = { spanAttrs: [], spanIds: [], findings: [], updatedAt: now, truncated: false };
        this.traces.set(scopeKey, state);
      } else {
        // Refresh LRU order and update timestamp
        this.traces.delete(scopeKey);
        state.updatedAt = now;
        this.traces.set(scopeKey, state);
      }

      if (state.spanAttrs.length < this.maxSpansPerTrace) {
        state.spanAttrs.push(attrs);
        state.spanIds.push(spanId);
      } else {
        state.truncated = true;
      }

      if (findings.length > 0) {
        if (state.findings.length < this.maxFindingsPerTrace) {
          const remaining = this.maxFindingsPerTrace - state.findings.length;
          if (findings.length > remaining) {
            state.findings.push(...findings.slice(0, remaining));
            state.truncated = true;
          } else {
            state.findings.push(...findings);
          }
        } else {
          state.truncated = true;
        }
      }

      if (isRoot) {
        this.writeSummary(span, scopeKey);
        this.markFinalized(scopeKey, now);
      }
    } catch (exc) {
      console.warn(
        `[Traccia] GuardrailDetectorProcessor.onEnd failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, state] of this.traces.entries()) {
      if (now - state.updatedAt > this.traceTtlMs) {
        this.traces.delete(key);
      } else {
        break;
      }
    }
    for (const [key, finalizedAt] of this.finalizedTraces.entries()) {
      if (now - finalizedAt > this.traceTtlMs) {
        this.finalizedTraces.delete(key);
      } else {
        break;
      }
    }
  }

  private evictIfFull<V>(map: Map<string, V>, limit: number): void {
    if (limit <= 0) {
      map.clear();
      return;
    }
    while (map.size >= limit) {
      const oldestKey = map.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  private markFinalized(scopeKey: string, now: number): void {
    this.finalizedTraces.delete(scopeKey);
    this.evictIfFull(this.finalizedTraces, this.maxTraces);
    if (this.maxTraces > 0) {
      this.finalizedTraces.set(scopeKey, now);
    }
  }

  private writeSummary(span: ISpan, scopeKey: string): void {
    const state = this.traces.get(scopeKey);
    if (!state) {
      return;
    }

    // Clear completed entry immediately once summary is finalized
    this.traces.delete(scopeKey);

    try {
      const summary = evaluateRun({
        allSpanAttrs: state.spanAttrs,
        spanIds: state.spanIds,
        findings: state.findings,
        heuristicsEnabled: this.heuristicsEnabled,
      });

      const limitations = [...summary.limitations];
      if (state.truncated) {
        limitations.push('Per-trace retention cap reached; summary reflects bounded trace data.');
      }

      const summaryJson = JSON.stringify({
        detected_categories: summary.detected_categories,
        triggered_categories: summary.triggered_categories,
        missing_categories: summary.missing_categories.map((m) => ({
          category: m.category,
          why_required: m.why_required,
          missing_confidence: m.missing_confidence,
          evidence_ref: m.evidence_ref,
        })),
        coverage_confidence: summary.coverage_confidence,
        capabilities_observed: summary.capabilities_observed,
        limitations,
      });

      span.setAttribute("guardrail.summary", summaryJson);
      span.setAttribute("guardrail.summary.detected_categories", summary.detected_categories);
      span.setAttribute("guardrail.summary.missing_count", summary.missing_categories.length);
      span.setAttribute("guardrail.summary.coverage_confidence", summary.coverage_confidence);

      if (state.findings.length > 0) {
        span.setAttribute("guardrail.findings", JSON.stringify(state.findings.map((f) => ({ ...f }))));
        span.setAttribute("guardrail.finding.count", state.findings.length);
      }
    } catch (exc) {
      console.warn(
        `[Traccia] GuardrailDetectorProcessor.writeSummary failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  public shutdown(): void {
    this.traces.clear();
    this.finalizedTraces.clear();
  }

  public forceFlush(_timeout?: number): void {
    // No-op - guardrails are computed on span end, not batched
  }
}

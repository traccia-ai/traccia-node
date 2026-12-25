/**
 * Traccia processor for OpenAI Agents SDK tracing.
 */

import { GuardrailCategory, SourceType, Confidence, EnforcementMode, createGuardrailFinding } from "../../guardrails/schema";
import { ATTR_GUARDRAIL_SOURCE_SDK, ATTR_GUARDRAIL_EVIDENCE_TYPE } from "../../guardrails/constants";

interface AgentsSpan {
  spanData: {
    type: string;
    name?: string;
    model?: string;
    modelConfig?: Record<string, unknown>;
    tools?: string[];
    handoffs?: string[];
    outputType?: string;
    input?: unknown;
    output?: unknown;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      input_tokens?: number;
      output_tokens?: number;
    };
    triggered?: boolean;
    response?: { id?: string };
  };
  spanId: string;
  /** Agents trace the span belongs to. */
  traceId?: string;
  /** Agents span this span was started under; null/undefined for a top-level span. */
  parentId?: string | null;
  /** ISO-8601 time the framework started the span. */
  startedAt?: string | null;
  /** ISO-8601 time the framework ended the span. */
  endedAt?: string | null;
  error?: { message?: string } | null;
}

interface AgentsTrace {
  traceId: string;
  name?: string;
  groupId?: string | null;
}

/** The part of a Traccia span this processor uses. */
interface TracciaSpanLike {
  startTimeNs?: number;
  setAttribute: (k: string, v: unknown) => void;
  end: (endTimeNs?: number) => void;
}

interface TracciaTracerLike {
  startSpan: (
    name: string,
    options?: { attributes?: Record<string, unknown>; parent?: unknown; startTimeNs?: number },
  ) => TracciaSpanLike;
}

/** Agents SDK ISO-8601 timestamp -> epoch nanoseconds, or undefined. */
function isoToNs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms * 1_000_000 : undefined;
}

/**
 * Now, on the clock the Agents SDK stamps spans with (`new Date().toISOString()`), so
 * the trace root and its spans compare on one clock. Traccia's default
 * (`performance.timeOrigin + performance.now()`) can drift from `Date` in a
 * long-running process.
 */
function nowNs(): number {
  return Date.now() * 1_000_000;
}

/** How many ended traces and spans stay resolvable as parents for late callbacks. */
const RECENTLY_ENDED_LIMIT = 1024;

function rememberEnded(map: Map<string, TracciaSpanLike>, key: string, span: TracciaSpanLike): void {
  map.delete(key);
  map.set(key, span);
  if (map.size > RECENTLY_ENDED_LIMIT) {
    for (const oldest of map.keys()) {
      map.delete(oldest); // Maps iterate in insertion order: this is the oldest entry
      break;
    }
  }
}

/** How long a span waits for its declared parent's start callback before falling back to the trace root. */
const DEFAULT_PARENT_WAIT_MS = 5_000;
/** How many spans can wait for their parent at once; the oldest is released past this. */
const PENDING_LIMIT = 1024;

/** A span whose declared parent has not started yet: its callbacks, held until it does. */
interface PendingSpan {
  start: AgentsSpan;
  parentId: string;
  /** When the start callback arrived (Date clock), for a span without `startedAt`. */
  startCallbackNs: number;
  end?: AgentsSpan;
  /** When the end callback arrived, for a span without `endedAt`. */
  endCallbackNs?: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** An end callback that arrived before its span's start callback, and when it arrived. */
interface EarlyEnd {
  span: AgentsSpan;
  callbackNs: number;
}

export interface TracciaAgentsTracingProcessorOptions {
  /** Milliseconds a span waits for its parent's start callback (default 5000). */
  parentWaitMs?: number;
}

/**
 * Traccia processor for OpenAI Agents SDK.
 *
 * The callbacks carry the run's hierarchy (`traceId`, `parentId`) and timing
 * (`startedAt`, `endedAt`). Each Agents trace becomes one Traccia trace under a root
 * span (nested in the caller's span when one is active), and each Agents span is
 * parented explicitly on the Traccia span of its Agents parent.
 *
 * The Agents SDK delivers span callbacks without awaiting them, after earlier
 * processors, so they can arrive late, out of order, and after the trace's end
 * callback. Spans therefore use the framework's timestamps; recently ended traces and
 * spans stay resolvable as parents; and a span whose declared parent has not started
 * yet is held until it does (or, if it never does, until `parentWaitMs`, then placed
 * under its trace root), since a Traccia span's parent cannot be changed once started.
 */
export class TracciaAgentsTracingProcessor {
  private readonly parentWaitMs: number;
  /** Agents spanId -> held span, and Agents parentId -> spanIds waiting on it. */
  private pending: Map<string, PendingSpan> = new Map();
  private waitingOn: Map<string, string[]> = new Map();
  /** Bounded: end callbacks that arrived before their span's start callback. */
  private earlyEnds: Map<string, EarlyEnd> = new Map();

  constructor(options: TracciaAgentsTracingProcessorOptions = {}) {
    const wait = options.parentWaitMs;
    this.parentWaitMs = typeof wait === "number" && wait >= 0 ? wait : DEFAULT_PARENT_WAIT_MS;
  }

  /** Agents traceId -> root Traccia span and the latest end time of its spans. */
  private traceMap: Map<string, { span: TracciaSpanLike; lastEndNs?: number }> = new Map();
  /** Agents spanId -> Traccia span and its Agents traceId. */
  private spanMap: Map<
    string,
    { span: TracciaSpanLike; traceId?: string; frameworkStartNs?: number; callbackStartNs: number }
  > = new Map();
  /** Bounded: Agents traceId / spanId -> ended Traccia span, for late child callbacks. */
  private endedTraces: Map<string, TracciaSpanLike> = new Map();
  private endedSpans: Map<string, TracciaSpanLike> = new Map();
  private tracer: unknown = null;

  private getTracer(): TracciaTracerLike {
    if (!this.tracer) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const traccia = require("../../index");
      this.tracer = traccia.getTracer("openai.agents");
    }
    return this.tracer as TracciaTracerLike;
  }

  /** Traccia span for an Agents span's parent: its parent span, else its trace's root. */
  private resolveParent(span: AgentsSpan): TracciaSpanLike | undefined {
    if (span.parentId) {
      const parent = this.spanMap.get(span.parentId)?.span ?? this.endedSpans.get(span.parentId);
      if (parent) return parent;
    }
    if (span.traceId) {
      const root = this.traceMap.get(span.traceId)?.span ?? this.endedTraces.get(span.traceId);
      if (root) return root;
    }
    // Unknown trace (processor registered mid-run): the caller's current span, if any.
    return undefined;
  }

  onTraceStart(trace: AgentsTrace): void {
    try {
      const attributes: Record<string, unknown> = {
        "agents.trace_id": trace.traceId,
        "agent.span.type": "trace",
      };
      if (trace.groupId) attributes["agents.group_id"] = String(trace.groupId);
      // One Traccia root span per Agents trace, so the run's spans form one trace
      // (inside the caller's span when there is one).
      const root = this.getTracer().startSpan(trace.name || "agents.trace", { attributes, startTimeNs: nowNs() });
      this.traceMap.set(trace.traceId, { span: root });
    } catch {
      // Don't break agent execution on tracing errors
    }
  }

  onTraceEnd(trace: AgentsTrace): void {
    try {
      const entry = this.traceMap.get(trace.traceId);
      this.traceMap.delete(trace.traceId);
      if (!entry) return;
      rememberEnded(this.endedTraces, trace.traceId, entry.span);
      // Never end before a child whose framework end time is past our clock.
      entry.span.end(Math.max(nowNs(), entry.lastEndNs ?? 0));
    } catch {
      // Don't break agent execution on tracing errors
    }
  }

  onSpanStart(span: AgentsSpan): void {
    try {
      // Saved now: a held span is started later, and must not take that time.
      const callbackNs = nowNs();
      if (span.parentId && !this.parentKnown(span.parentId)) {
        this.hold(span, span.parentId, callbackNs);
        return;
      }
      this.startSpan(span, callbackNs);
    } catch {
      // Don't break agent execution on tracing errors
    }
  }

  /** True once the parent's Traccia span exists (running or recently ended). */
  private parentKnown(parentId: string): boolean {
    return this.spanMap.has(parentId) || this.endedSpans.has(parentId);
  }

  /** Hold a span until its declared parent starts, with a bounded wait. */
  private hold(span: AgentsSpan, parentId: string, startCallbackNs: number): void {
    const entry: PendingSpan = { start: span, parentId, startCallbackNs };
    this.pending.set(span.spanId, entry);
    const siblings = this.waitingOn.get(parentId) ?? [];
    siblings.push(span.spanId);
    this.waitingOn.set(parentId, siblings);
    entry.timer = setTimeout(() => this.waitExpired(span.spanId), this.parentWaitMs);
    // Never keep the process alive just to place a span.
    (entry.timer as { unref?: () => void }).unref?.();
    if (this.pending.size > PENDING_LIMIT) {
      for (const oldest of this.pending.keys()) {
        this.release(oldest);
        break;
      }
    }
  }

  /**
   * A held span's wait ran out. If its parent is held too, it keeps waiting: the parent
   * may still start under its own parent, and starting it (or the parent's own wait
   * running out) releases this span. Only a span whose parent is not held, or one in a
   * parent-id loop, is released here.
   */
  private waitExpired(spanId: string): void {
    const entry = this.pending.get(spanId);
    if (!entry) return;
    entry.timer = undefined;
    const seen = new Set<string>([spanId]);
    for (
      let parentId: string | undefined = entry.parentId;
      parentId !== undefined && this.pending.has(parentId);
      parentId = this.pending.get(parentId)?.parentId
    ) {
      // A loop of held spans has no ancestor whose wait can end it: release it now.
      if (seen.has(parentId)) {
        this.release(spanId);
        return;
      }
      // An ancestor still waiting on its own timer releases this span when it starts.
      if (this.pending.get(parentId)?.timer !== undefined) return;
      seen.add(parentId);
    }
    this.release(spanId);
  }

  /**
   * Stop waiting for a held span. If its parent is held too, the topmost held ancestor
   * is released first: starting it releases its waiting children, so each span still
   * starts under its own parent rather than the trace root. Applies to eviction,
   * forceFlush()/shutdown(), parent-id loops, and a wait that ran out with no held
   * ancestor still waiting, whatever order the spans were held in.
   */
  private release(spanId: string): void {
    let top = spanId;
    const seen = new Set<string>([spanId]);
    for (
      let parentId = this.pending.get(top)?.parentId;
      parentId !== undefined && this.pending.has(parentId) && !seen.has(parentId);
      parentId = this.pending.get(top)?.parentId
    ) {
      // `seen` stops a parent-id loop in malformed callbacks.
      seen.add(parentId);
      top = parentId;
    }
    this.releaseOne(top);
    // Normally already released through its ancestor; this covers the loop case.
    if (top !== spanId) this.releaseOne(spanId);
  }

  /**
   * Start one held span under whatever its parent resolves to now (its parent, or the
   * trace root if the parent never arrived), then replay its end.
   */
  private releaseOne(spanId: string): void {
    const entry = this.pending.get(spanId);
    if (!entry) return;
    this.pending.delete(spanId);
    if (entry.timer) clearTimeout(entry.timer);
    const parentId = entry.parentId;
    const siblings = this.waitingOn.get(parentId)?.filter((id) => id !== spanId) ?? [];
    if (siblings.length) this.waitingOn.set(parentId, siblings);
    else this.waitingOn.delete(parentId);
    try {
      this.startSpan(entry.start, entry.startCallbackNs);
      if (entry.end) this.endSpan(entry.end, entry.endCallbackNs ?? nowNs());
    } catch {
      // Don't break agent execution on tracing errors
    }
  }

  /** Start a span's Traccia span, then release any spans that were waiting on it. */
  private startSpan(span: AgentsSpan, callbackNs: number): void {
    this.createSpan(span, callbackNs);
    const waiting = this.waitingOn.get(span.spanId);
    if (waiting) {
      for (const childId of [...waiting]) this.release(childId);
    }
    // Its end arrived first (its start was delayed more): end it now.
    const earlyEnd = this.earlyEnds.get(span.spanId);
    if (earlyEnd) {
      this.earlyEnds.delete(span.spanId);
      this.endSpan(earlyEnd.span, earlyEnd.callbackNs);
    }
  }

  private createSpan(span: AgentsSpan, callbackStartNs: number): void {
    const spanData = span.spanData;
    const spanName = this.getSpanName(spanData);
    const attributes = this.extractAttributes(spanData);
    if (span.traceId) attributes["agents.trace_id"] = span.traceId;
    attributes["agents.span_id"] = span.spanId;
    if (span.parentId) attributes["agents.parent_id"] = span.parentId;

    const parent = this.resolveParent(span);
    // Without `startedAt`, the time the start callback arrived (Date clock, as the root).
    const frameworkStartNs = isoToNs(span.startedAt);
    let startTimeNs = frameworkStartNs ?? callbackStartNs;
    if (typeof parent?.startTimeNs === "number") {
      // ISO timestamps carry milliseconds; keep children inside their parent.
      startTimeNs = Math.max(startTimeNs, parent.startTimeNs);
    }

    const tracciaSpan = this.getTracer().startSpan(spanName, { attributes, parent, startTimeNs });
    this.spanMap.set(span.spanId, { span: tracciaSpan, traceId: span.traceId, frameworkStartNs, callbackStartNs });
  }

  onSpanEnd(span: AgentsSpan): void {
    this.endSpan(span, nowNs());
  }

  /** End a span; `callbackNs` is when its end callback arrived, kept through any wait. */
  private endSpan(span: AgentsSpan, callbackNs: number): void {
    const held = this.pending.get(span.spanId);
    if (held) {
      // Still waiting for its parent: end it when it is started.
      held.end = span;
      held.endCallbackNs = callbackNs;
      return;
    }
    const entry = this.spanMap.get(span.spanId);
    if (!entry) {
      // Not started yet (its start callback is delayed): end it when it starts.
      // An end for a span already ended is a duplicate and is ignored.
      if (!this.endedSpans.has(span.spanId)) {
        this.earlyEnds.set(span.spanId, { span, callbackNs });
        if (this.earlyEnds.size > RECENTLY_ENDED_LIMIT) {
          for (const oldest of this.earlyEnds.keys()) {
            this.earlyEnds.delete(oldest);
            break;
          }
        }
      }
      return;
    }
    this.spanMap.delete(span.spanId);
    const tracciaSpan = entry.span;
    rememberEnded(this.endedSpans, span.spanId, tracciaSpan);

    const startNs = tracciaSpan.startTimeNs ?? entry.callbackStartNs;
    const frameworkEndNs = isoToNs(span.endedAt);
    let endTimeNs: number;
    if (entry.frameworkStartNs !== undefined && frameworkEndNs !== undefined) {
      // Both Agents timestamps: the framework's end, never before the (clamped) start.
      endTimeNs = Math.max(frameworkEndNs, startNs);
    } else {
      // Otherwise the time between the two callbacks, from the span's start, so a
      // framework time is never paired with a callback time (a recorded start with no
      // end would otherwise span everything since that start).
      endTimeNs = startNs + Math.max(callbackNs - entry.callbackStartNs, 0);
    }
    const traceEntry = entry.traceId ? this.traceMap.get(entry.traceId) : undefined;
    if (traceEntry) {
      traceEntry.lastEndNs = Math.max(traceEntry.lastEndNs ?? 0, endTimeNs);
    }

    try {
      this.finishSpan(tracciaSpan, span);
    } catch {
      // Don't break agent execution on tracing errors; the span is still ended below.
    }
    try {
      tracciaSpan.end(endTimeNs);
    } catch {
      // ignore
    }
  }

  private finishSpan(tracciaSpan: TracciaSpanLike, span: AgentsSpan): void {
    const spanData = span.spanData;

    // Update attributes with final data
    this.updateSpanAttributes(tracciaSpan, spanData);

    // Record error if present
    if (span.error) {
      const errorMsg = span.error.message || "Unknown error";
      tracciaSpan.setAttribute("error", true);
      tracciaSpan.setAttribute("error.message", errorMsg);
    }

    // Record guardrail finding for guardrail spans
    if (spanData.type === "guardrail") {
      const guardrailName = spanData.name || "unknown";
      const triggered = spanData.triggered ?? false;
      const finding = createGuardrailFinding({
        category: GuardrailCategory.MODERATION,
        name: guardrailName,
        source_type: SourceType.PROVIDER_NATIVE,
        confidence: Confidence.HIGH,
        triggered,
        enforcement_mode: EnforcementMode.WARN,
        detection_reason: "Detected via OpenAI Agents SDK guardrail span",
        evidence_ref: {
          trace_id: undefined,
          span_id: span.spanId,
          integration: "openai_agents",
          attribute_keys: ["agent.guardrail.triggered", "guardrail.triggered"],
        },
      });
      tracciaSpan.setAttribute("guardrail.findings", JSON.stringify([finding]));
    }
  }

  private getSpanName(spanData: AgentsSpan["spanData"]): string {
    const spanType = spanData.type;
    if (spanType === "agent") {
      return `agent.${spanData.name || "unknown"}`;
    }
    if (spanType === "generation") {
      return "llm.agents.generation";
    }
    if (spanType === "function") {
      return `agent.tool.${spanData.name || "unknown"}`;
    }
    if (spanType === "handoff") {
      return "agent.handoff";
    }
    if (spanType === "guardrail") {
      return `agent.guardrail.${spanData.name || "unknown"}`;
    }
    if (spanType === "response") {
      return "agent.response";
    }
    if (spanType === "custom") {
      return `agent.custom.${spanData.name || "unknown"}`;
    }
    return `agent.${spanType}`;
  }

  private extractAttributes(spanData: AgentsSpan["spanData"]): Record<string, unknown> {
    const attrs: Record<string, unknown> = {
      "agent.span.type": spanData.type,
    };

    const spanType = spanData.type;

    if (spanType === "agent") {
      if (spanData.name) attrs["agent.name"] = spanData.name;
      if (spanData.tools) attrs["agent.tools"] = JSON.stringify(spanData.tools).slice(0, 500);
      if (spanData.handoffs) attrs["agent.handoffs"] = JSON.stringify(spanData.handoffs).slice(0, 500);
      if (spanData.outputType) attrs["agent.output_type"] = String(spanData.outputType);
    } else if (spanType === "generation") {
      if (spanData.model) attrs["llm.model"] = String(spanData.model);
      if (spanData.modelConfig) attrs["llm.model_config"] = JSON.stringify(spanData.modelConfig).slice(0, 500);
    } else if (spanType === "function") {
      if (spanData.name) attrs["agent.tool.name"] = spanData.name;
    } else if (spanType === "handoff") {
      // handoffs have from_agent and to_agent in span_data
    } else if (spanType === "guardrail") {
      const guardrailName = spanData.name || "unknown";
      if (guardrailName) attrs["agent.guardrail.name"] = guardrailName;
      if (guardrailName) attrs["guardrail.name"] = guardrailName;
      attrs["guardrail.source_sdk"] = ATTR_GUARDRAIL_SOURCE_SDK;
      attrs["guardrail.evidence_type"] = ATTR_GUARDRAIL_EVIDENCE_TYPE;
    }

    return attrs;
  }

  private updateSpanAttributes(tracciaSpan: { setAttribute: (k: string, v: unknown) => void }, spanData: AgentsSpan["spanData"]): void {
    const spanType = spanData.type;

    if (spanType === "generation") {
      const usage = spanData.usage;
      if (usage) {
        const inputTokens = usage.input_tokens || usage.prompt_tokens;
        const outputTokens = usage.output_tokens || usage.completion_tokens;
        if (inputTokens !== undefined) {
          tracciaSpan.setAttribute("llm.usage.input_tokens", inputTokens);
          tracciaSpan.setAttribute("llm.usage.prompt_tokens", inputTokens);
        }
        if (outputTokens !== undefined) {
          tracciaSpan.setAttribute("llm.usage.output_tokens", outputTokens);
          tracciaSpan.setAttribute("llm.usage.completion_tokens", outputTokens);
        }
        if (inputTokens !== undefined && outputTokens !== undefined) {
          tracciaSpan.setAttribute("llm.usage.total_tokens", inputTokens + outputTokens);
        }
      }
      if (spanData.input) {
        try {
          tracciaSpan.setAttribute("llm.input", JSON.stringify(spanData.input).slice(0, 1000));
        } catch {
          tracciaSpan.setAttribute("llm.input", String(spanData.input).slice(0, 1000));
        }
      }
      if (spanData.output) {
        try {
          tracciaSpan.setAttribute("llm.output", JSON.stringify(spanData.output).slice(0, 1000));
        } catch {
          tracciaSpan.setAttribute("llm.output", String(spanData.output).slice(0, 1000));
        }
      }
    } else if (spanType === "function") {
      if (spanData.input) tracciaSpan.setAttribute("agent.tool.input", String(spanData.input).slice(0, 500));
      if (spanData.output) tracciaSpan.setAttribute("agent.tool.output", String(spanData.output).slice(0, 500));
    } else if (spanType === "guardrail") {
      const triggered = spanData.triggered ?? false;
      tracciaSpan.setAttribute("agent.guardrail.triggered", triggered);
      tracciaSpan.setAttribute("guardrail.triggered", triggered);
    } else if (spanType === "response") {
      if (spanData.response?.id) {
        tracciaSpan.setAttribute("agent.response.id", spanData.response.id);
      }
    }
  }

  shutdown(): void {
    this.releaseAll();
    this.traceMap.clear();
    this.spanMap.clear();
    this.endedTraces.clear();
    this.endedSpans.clear();
    this.earlyEnds.clear();
  }

  forceFlush(): void {
    // Spans still waiting for a parent are placed now so they reach the exporter;
    // Traccia flushes at the provider level.
    this.releaseAll();
  }

  /** Start every held span, under its trace root when its parent never arrived. */
  private releaseAll(): void {
    for (const spanId of [...this.pending.keys()]) this.release(spanId);
  }
}
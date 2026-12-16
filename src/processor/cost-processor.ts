/**
 * Cost annotation processor (aligned with traccia-py).
 */

import { ISpan, ISpanProcessor } from '../types';
import { PricingTable, snapshotAgeDays } from '../config/pricing-config';
import { CostResolver, getResolver, setResolver } from './cost-resolver';

const WARN_AFTER_DAYS = 30;
const INFO_AFTER_DAYS = 7;

let stalenessWarned = false;

export interface CostAnnotatingProcessorOptions {
  pricingTable?: PricingTable;
  pricingSource?: string;
  pricingGeneratedAt?: string;
  /** LiteLLM commit the pricing snapshot was built from, when known. */
  pricingSourceRef?: string | null;
}

/**
 * Set the cached pricing table (used during initialization).
 * @deprecated Use getResolver().update(pricing) instead.
 */
export function setCachedPricing(pricing: PricingTable): void {
  getResolver().update(pricing);
}

/**
 * Compute cost for a given model and token counts. A vendor in STRICT_VENDORS is priced only
 * from its own entries. promptTokens is uncached input; cacheReadTokens use the cached rate.
 */
export function computeCost(
  model: string,
  promptTokens: number,
  completionTokens: number,
  vendor?: string,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
): number | undefined {
  return getResolver().compute(
    model,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    vendor,
  );
}

function checkAndLogStaleness(generatedAt: string, ageDays: number | undefined): void {
  if (stalenessWarned || ageDays == null) {
    return;
  }

  if (ageDays > WARN_AFTER_DAYS) {
    stalenessWarned = true;
    console.warn(
      `Traccia SDK pricing snapshot is ${Math.floor(ageDays)} days old (from ${generatedAt}). ` +
        'Run pricing refresh for the latest rates, or view costs on the Traccia platform.',
    );
  } else if (ageDays > INFO_AFTER_DAYS) {
    stalenessWarned = true;
    console.info(
      `Traccia SDK pricing snapshot is ${Math.floor(ageDays)} days old (from ${generatedAt}).`,
    );
  }
}

function readTokenCount(
  attrs: Record<string, unknown>,
  primary: string,
  alias: string,
  legacy?: string,
): number | undefined {
  const value = attrs[primary] ?? attrs[alias] ?? (legacy ? attrs[legacy] : undefined);
  return typeof value === 'number' ? value : undefined;
}

/**
 * Cost annotation processor.
 */
export class CostAnnotatingProcessor implements ISpanProcessor {
  private pricingSource: string;
  private pricingGeneratedAt: string;
  private pricingSourceRef: string | null;

  constructor(options: CostAnnotatingProcessorOptions = {}) {
    if (options.pricingTable) {
      getResolver().update(
        options.pricingTable,
        options.pricingSource,
        options.pricingGeneratedAt,
      );
    }
    const resolver = getResolver();
    this.pricingSource = options.pricingSource ?? resolver.getSource;
    this.pricingGeneratedAt = options.pricingGeneratedAt ?? resolver.getGeneratedAt;
    this.pricingSourceRef = options.pricingSourceRef ?? null;
  }

  updatePricingTable(
    pricingTable: PricingTable,
    pricingSource?: string,
    pricingGeneratedAt?: string,
    /** null means the new table's commit is unknown; omit it to keep the current one. */
    pricingSourceRef?: string | null,
  ): void {
    getResolver().update(pricingTable, pricingSource, pricingGeneratedAt);
    if (pricingSourceRef !== undefined) {
      this.pricingSourceRef = pricingSourceRef;
    }
    if (pricingSource) {
      this.pricingSource = pricingSource;
    }
    if (pricingGeneratedAt) {
      this.pricingGeneratedAt = pricingGeneratedAt;
    }
  }

  onEnd(span: ISpan): void {
    try {
      const attrs = span.attributes || {};
      if (attrs['llm.cost.usd'] != null) {
        return;
      }

      const spanType = String(attrs['span.type'] ?? '').toLowerCase();
      if (spanType && spanType !== 'llm') {
        return;
      }

      const model = (attrs['llm.model'] ?? attrs['model']) as string | undefined;
      const promptTokens = readTokenCount(
        attrs,
        'llm.usage.prompt_tokens',
        'llm.usage.input_tokens',
        'input_tokens',
      );
      const completionTokens = readTokenCount(
        attrs,
        'llm.usage.completion_tokens',
        'llm.usage.output_tokens',
        'output_tokens',
      );
      const cacheReadTokens = readTokenCount(attrs, 'llm.usage.cache_read_tokens', 'llm.usage.cache_read_tokens') ?? 0;
      const cacheWriteTokens = readTokenCount(attrs, 'llm.usage.cache_write_tokens', 'llm.usage.cache_write_tokens') ?? 0;

      if (!model || promptTokens == null || completionTokens == null) {
        return;
      }

      const resolver = getResolver();
      const vendor = attrs['llm.vendor'] as string | undefined;
      const detailed = resolver.computeDetailed(
        model,
        promptTokens,
        completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        vendor,
      );
      if (detailed == null) {
        return;
      }
      const cost = detailed.cost;
      if (detailed.cacheFallback) {
        span.setAttribute('llm.pricing.cache_fallback', true);
      }

      checkAndLogStaleness(this.pricingGeneratedAt, snapshotAgeDays(this.pricingGeneratedAt));

      span.setAttribute('llm.cost.usd', cost);
      span.setAttribute('cost_usd', cost);

      const usageSource =
        (attrs['llm.usage.source'] as string | undefined) ||
        (attrs['llm.cost.source'] as string | undefined) ||
        'unknown';
      span.setAttribute('llm.usage.source', usageSource);
      span.setAttribute('llm.cost.source', usageSource);
      span.setAttribute('llm.pricing.source', this.pricingSource);

      span.setAttribute('llm.pricing.model_key', detailed.match.key);
      span.setAttribute('llm.pricing.match_kind', detailed.match.kind);
      if (detailed.match.provider) {
        span.setAttribute('llm.pricing.provider', detailed.match.provider);
      }

      span.setAttribute('llm.pricing.generated_at', this.pricingGeneratedAt);
      const ageDays = snapshotAgeDays(this.pricingGeneratedAt);
      if (ageDays != null) {
        span.setAttribute('llm.pricing.age_days', Math.floor(ageDays));
      }
      span.setAttribute('llm.pricing.snapshot_version', this.pricingGeneratedAt);
      if (this.pricingSourceRef) {
        span.setAttribute('llm.pricing.source_ref', this.pricingSourceRef);
      }
    } catch {
      // Silently fail
    }
  }

  async shutdown(): Promise<void> {
    // No-op
  }

  async forceFlush(): Promise<void> {
    // No-op
  }
}

export { CostResolver, getResolver, setResolver };

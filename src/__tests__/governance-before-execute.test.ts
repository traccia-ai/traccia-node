/**
 * TRC-303: onBeforeExecute governance hooks must fire through the ordinary
 * provider lifecycle, not only when triggerBeforeExecute is called by hand.
 */

import { TracerProvider } from '../tracer/provider';
import { GovernanceEnrichmentProcessor } from '../processor/governance-enrichment';
import { GovernanceHook, governanceHooks } from '../governance/hooks';
import { ISpan, ISpanProcessor } from '../types';

function clearGlobalHooks(): void {
  governanceHooks.getHooks().splice(0);
}

describe('span start dispatch (TRC-303)', () => {
  afterEach(clearGlobalHooks);

  it('runs onBeforeExecute and onAfterExecute once each for an ordinary span', () => {
    const provider = new TracerProvider();
    provider.addSpanProcessor(new GovernanceEnrichmentProcessor());

    const counts = { before: 0, after: 0 };
    governanceHooks.registerHooks({
      onBeforeExecute: () => {
        counts.before++;
      },
      onAfterExecute: () => {
        counts.after++;
      },
    });

    const span = provider.getTracer('t').startSpan('op');
    expect(counts).toEqual({ before: 1, after: 0 });

    span.end();
    expect(counts).toEqual({ before: 1, after: 1 });
  });

  it('runs the before hook before the span body, with the live span', async () => {
    const provider = new TracerProvider();
    provider.addSpanProcessor(new GovernanceEnrichmentProcessor());

    const order: string[] = [];
    let seen: ISpan | undefined;
    governanceHooks.registerHooks({
      onBeforeExecute: (span) => {
        seen = span;
        order.push(`before:${span.name}`);
      },
      onAfterExecute: (span) => {
        order.push(`after:${span.name}`);
      },
    });

    await provider.getTracer('t').startActiveSpan('op', (span) => {
      order.push('body');
      expect(seen).toBe(span);
      expect(span.isRecording()).toBe(true);
    });

    expect(order).toEqual(['before:op', 'body', 'after:op']);
  });

  it('calls processor onStart for every span, parent before child', () => {
    const provider = new TracerProvider();
    const events: string[] = [];
    const processor: ISpanProcessor = {
      onStart: (span) => events.push(`start:${span.name}`),
      onEnd: (span) => events.push(`end:${span.name}`),
      shutdown: () => undefined,
      forceFlush: () => undefined,
    };
    provider.addSpanProcessor(processor);

    const tracer = provider.getTracer('t');
    const parent = tracer.startSpan('parent');
    const child = tracer.startSpan('child', { parent });
    child.end();
    parent.end();

    expect(events).toEqual(['start:parent', 'start:child', 'end:child', 'end:parent']);
  });

  it('lets onStart set attributes that survive to onEnd', () => {
    const provider = new TracerProvider();
    let atEnd: unknown;
    provider.addSpanProcessor({
      onStart: (span) => span.setAttribute('gov.pre', 'checked'),
      onEnd: (span) => {
        atEnd = span.attributes['gov.pre'];
      },
      shutdown: () => undefined,
      forceFlush: () => undefined,
    });

    provider.getTracer('t').startSpan('op').end();
    expect(atEnd).toBe('checked');
  });

  it('keeps creating spans when a processor onStart throws', () => {
    const provider = new TracerProvider();
    const ended: string[] = [];
    provider.addSpanProcessor({
      onStart: () => {
        throw new Error('boom');
      },
      onEnd: () => undefined,
      shutdown: () => undefined,
      forceFlush: () => undefined,
    });
    provider.addSpanProcessor({
      onEnd: (span) => ended.push(span.name),
      shutdown: () => undefined,
      forceFlush: () => undefined,
    });

    const span = provider.getTracer('t').startSpan('op');
    span.end();
    expect(ended).toEqual(['op']);
  });

  it('swallows a rejected async before hook without an unhandled rejection', async () => {
    const provider = new TracerProvider();
    provider.addSpanProcessor(new GovernanceEnrichmentProcessor());

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const hook: GovernanceHook = {
        onBeforeExecute: async () => {
          throw new Error('async boom');
        },
      };
      governanceHooks.registerHooks(hook);

      provider.getTracer('t').startSpan('op').end();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
  });
});

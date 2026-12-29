/**
 * Every span carries session.id and user.id, read from the runtime config when the
 * span starts, so setSessionId()/setUserId() called after init() reach later spans.
 * The dashboard reads a trace's session from span attributes only.
 *
 * Checks both attribute sets a span exports: the Traccia span's own (sent by the OTLP
 * and HTTP exporters) and the underlying OpenTelemetry span's.
 */
import { TracerProvider } from '../tracer/provider';
import { setSessionId, setUserId } from '../config/runtime-config';
import { ISpan } from '../types';

function attributeSets(span: ISpan): Record<string, unknown>[] {
  const otel = (span as unknown as { otelSpan: { attributes: Record<string, unknown> } }).otelSpan;
  return [span.attributes, otel.attributes];
}

function expectIds(span: ISpan, ids: Record<string, string>): void {
  for (const attrs of attributeSets(span)) expect(attrs).toMatchObject(ids);
}

function expectNoId(span: ISpan, key: string): void {
  for (const attrs of attributeSets(span)) expect(attrs).not.toHaveProperty(key);
}

describe('session.id and user.id on spans', () => {
  const tracer = new TracerProvider().getTracer('span-identity-test');

  afterEach(() => {
    setSessionId(undefined);
    setUserId(undefined);
  });

  it('writes the configured session and user ids on every span', () => {
    setSessionId('session-1');
    setUserId('user-1');

    const parent = tracer.startSpan('parent');
    const child = tracer.startSpan('child', { parent });
    child.end();
    parent.end();

    for (const span of [parent, child]) expectIds(span, { 'session.id': 'session-1', 'user.id': 'user-1' });
  });

  it('applies a setter call made after spans already started to the next span only', () => {
    setSessionId('session-1');
    setUserId('user-1');
    const before = tracer.startSpan('before');

    setSessionId('session-2');
    setUserId('user-2');
    const after = tracer.startSpan('after');
    before.end();
    after.end();

    expectIds(before, { 'session.id': 'session-1', 'user.id': 'user-1' });
    expectIds(after, { 'session.id': 'session-2', 'user.id': 'user-2' });
  });

  it('leaves the attributes off when no id is configured', () => {
    const span = tracer.startSpan('anonymous');
    span.end();

    expectNoId(span, 'session.id');
    expectNoId(span, 'user.id');
  });

  it('stops writing an id once it is cleared', () => {
    setSessionId('session-1');
    setSessionId(undefined);
    const span = tracer.startSpan('cleared');
    span.end();

    expectNoId(span, 'session.id');
  });

  it('keeps ids passed explicitly as span attributes', () => {
    setSessionId('session-config');
    setUserId('user-config');
    const span = tracer.startSpan('explicit', {
      attributes: { 'session.id': 'session-span', 'user.id': 'user-span' },
    });
    span.end();

    expectIds(span, { 'session.id': 'session-span', 'user.id': 'user-span' });
  });

  it('does not modify the attributes object the caller passed', () => {
    setSessionId('session-1');
    const attributes = { k: 'v' };
    tracer.startSpan('caller-object', { attributes }).end();

    expect(attributes).toEqual({ k: 'v' });
  });

  it('writes the ids on spans started with startActiveSpan', async () => {
    setSessionId('session-1');
    setUserId('user-1');
    let captured: ISpan | undefined;
    await tracer.startActiveSpan('active', (span) => {
      captured = span;
    });

    expectIds(captured as ISpan, { 'session.id': 'session-1', 'user.id': 'user-1' });
  });
});

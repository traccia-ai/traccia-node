import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { FileExporter } from '../exporter/file-exporter';
import { TracerProvider } from '../tracer/provider';

describe('FileExporter event timestamps', () => {
  let tmpDir: string;
  let filePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-events-'));
    filePath = path.join(tmpDir, 'traces.jsonl');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes the timestamps of custom and exception events', async () => {
    const provider = new TracerProvider();
    const span = provider.getTracer('test').startSpan('span-with-events');
    span.addEvent('checkpoint', { step: 1 });
    span.recordException(new Error('boom'));
    span.end();

    const exporter = new FileExporter({ filePath });
    await expect(exporter.export([span])).resolves.toBe(true);
    await exporter.shutdown();

    const payload = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const events = payload.scopeSpans[0].spans[0].events;
    expect(span.events[0].timestamp).toBeGreaterThan(0);
    expect(events[0].timestamp_ns).toBeGreaterThan(0);
    expect(events.map((event: { name: string }) => event.name)).toEqual([
      'checkpoint',
      'exception',
    ]);
    expect(events.map((event: { timestamp_ns?: number }) => event.timestamp_ns)).toEqual(
      span.events.map((event) => event.timestamp)
    );
    expect(typeof events[1].timestamp_ns).toBe('number');
    expect(events[0].attributes).toEqual({ step: 1 });
  });
});

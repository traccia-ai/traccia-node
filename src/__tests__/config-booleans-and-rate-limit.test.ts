/**
 * PR #59 review: TOML booleans written as strings, a rate limit under one span per second, and
 * spans still inside the rate limiter when the app flushes or shuts down.
 *
 * The boolean table is the same as BOOLEAN_STRINGS in traccia-py's test_config_precedence.py, so
 * both SDKs read one traccia.toml the same way.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from '../config/config';
import { RateLimiter, RateLimitingSpanProcessor } from '../processor/rate-limiter';
import { ISpan, ISpanProcessor } from '../types';

const BOOLEAN_STRINGS: Array<[string, boolean]> = [
  ['"true"', true], ['"false"', false],
  ['"1"', true], ['"0"', false],
  ['"yes"', true], ['"no"', false],
  ['"on"', true], ['"off"', false],
  ['"True"', true], ['"FALSE"', false],
  ['true', true], ['false', false],
];

describe('traccia.toml booleans', () => {
  let dir: string;
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => {
    saved = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('TRACCIA_') || key.startsWith('AGENT_DASHBOARD_')) delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-bool-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = saved;
  });

  test.each(BOOLEAN_STRINGS)('enable_console = %s reads as %s', (written, expected) => {
    const file = path.join(dir, 'traccia.toml');
    fs.writeFileSync(file, `[exporters]\nenable_console = ${written}\n`);
    expect(loadConfig(file).exporters.enable_console).toBe(expected);
  });

  it('a string that is not a boolean falls back to the default instead of counting as true', () => {
    const file = path.join(dir, 'traccia.toml');
    fs.writeFileSync(file, '[exporters]\nenable_console = "maybe"\n');
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(loadConfig(file).exporters.enable_console).toBe(false);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('a rate limit under one span per second', () => {
  afterEach(() => jest.useRealTimers());

  it('lets a span through after an idle period at 0.5 spans per second', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const limiter = new RateLimiter({ maxSpansPerSecond: 0.5, maxBlockMs: 0 });
    jest.advanceTimersByTime(10_000);
    expect(await limiter.acquire()).toBe(true);
  });
});

describe('spans still inside the rate limiter', () => {
  const span = { name: 'within-limit' } as unknown as ISpan;

  function slowNext(): { next: ISpanProcessor; received: string[]; flushed: string[][] } {
    const received: string[] = [];
    const flushed: string[][] = [];
    const next: ISpanProcessor = {
      onStart: () => undefined,
      onEnd: (s: ISpan) => { received.push(s.name); },
      forceFlush: async () => { flushed.push([...received]); },
      shutdown: async () => { flushed.push([...received]); },
    } as unknown as ISpanProcessor;
    return { next, received, flushed };
  }

  it('forceFlush() waits for a span the limiter accepted but has not handed on yet', async () => {
    const { next, flushed } = slowNext();
    const processor = new RateLimitingSpanProcessor({ maxSpansPerSecond: 1, maxBlockMs: 50, nextProcessor: next });
    void processor.onEnd(span); // takes the only token
    void processor.onEnd(span); // blocks for a token: still inside the limiter
    await processor.forceFlush();
    expect(flushed[0]).toEqual(['within-limit']);
  });

  it('shutdown() waits for spans still inside the limiter before shutting the next processor down', async () => {
    const { next, flushed } = slowNext();
    const processor = new RateLimitingSpanProcessor({ maxSpansPerSecond: 1, maxBlockMs: 2000, nextProcessor: next });
    void processor.onEnd(span);
    void processor.onEnd(span); // gets a token after about a second
    await processor.shutdown();
    expect(flushed[0]).toEqual(['within-limit', 'within-limit']);
  });
});

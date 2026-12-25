/**
 * TOML booleans written as strings, unknown traccia.toml keys, and spans still inside the rate
 * limiter when the app flushes or shuts down.
 *
 * The boolean table is the same as BOOLEAN_STRINGS in traccia-py's test_config_precedence.py, so
 * both SDKs read one traccia.toml the same way.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from '../config/config';
import { RateLimitingSpanProcessor } from '../processor/rate-limiter';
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

describe('forceFlush(timeoutMs) with a span still inside the rate limiter', () => {
  const span = { name: 'within-limit' } as unknown as ISpan;

  // One token a second: the second span waits about a second inside the limiter.
  function limiterWithWaitingSpan(received: { timeoutMs?: number }): RateLimitingSpanProcessor {
    const next = {
      onStart: () => undefined,
      onEnd: () => undefined,
      forceFlush: async (timeoutMs?: number) => { received.timeoutMs = timeoutMs; },
      shutdown: async () => undefined,
    } as unknown as ISpanProcessor;
    const processor = new RateLimitingSpanProcessor({ maxSpansPerSecond: 1, maxBlockMs: 3000, nextProcessor: next });
    void processor.onEnd(span); // takes the only token
    void processor.onEnd(span); // waits for the next token
    return processor;
  }

  it('passes the batch processor only the time left after the limiter wait', async () => {
    const received: { timeoutMs?: number } = {};
    await limiterWithWaitingSpan(received).forceFlush(2000);
    expect(received.timeoutMs).toBeLessThan(1500);
  });

  it('returns within the budget when the limiter wait alone would exceed it', async () => {
    const received: { timeoutMs?: number } = {};
    const started = Date.now();
    await limiterWithWaitingSpan(received).forceFlush(50);
    expect(Date.now() - started).toBeLessThan(300);
  });
});

describe('environment and traccia.toml values that are not well-formed', () => {
  let dir: string;
  let saved: NodeJS.ProcessEnv;
  let error: jest.SpyInstance;
  beforeEach(() => {
    saved = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('TRACCIA_') || key.startsWith('AGENT_DASHBOARD_') || key === 'OTEL_SERVICE_NAME') {
        delete process.env[key];
      }
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-values-'));
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    error.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = saved;
  });

  function writeToml(body: string): string {
    const file = path.join(dir, 'traccia.toml');
    fs.writeFileSync(file, body);
    return file;
  }

  // The same table as ENV_BOOLEAN_STRINGS in traccia-py's test_config_precedence.py.
  const ENV_BOOLEAN_STRINGS: Array<[string, boolean]> = [
    ['true', true], ['false', false],
    ['1', true], ['0', false],
    ['yes', true], ['no', false],
    ['on', true], ['off', false],
    ['y', true], ['n', false],
    ['t', true], ['f', false],
    ['TRUE', true], [' Off ', false],
  ];

  test.each(ENV_BOOLEAN_STRINGS)('TRACCIA_ENABLE_CONSOLE=%j reads as %s', (written, expected) => {
    process.env.TRACCIA_ENABLE_CONSOLE = written;
    process.env.TRACCIA_DEBUG = written;
    const config = loadConfig(writeToml(''));
    expect(config.exporters.enable_console).toBe(expected);
    expect(config.logging.debug).toBe(expected);
  });

  it('an unparsable TRACCIA_SAMPLE_RATE is reported and leaves the file value in place', () => {
    process.env.TRACCIA_SAMPLE_RATE = 'bogus';
    expect(loadConfig(writeToml('[tracing]\nsample_rate = 0.3\n')).tracing.sample_rate).toBe(0.3);
    expect(error).toHaveBeenCalled();
  });

  it('an unparsable TRACCIA_MAX_SPANS_PER_SECOND is reported and leaves the file value in place', () => {
    process.env.TRACCIA_MAX_SPANS_PER_SECOND = 'bogus';
    const file = writeToml('[rate_limiting]\nmax_spans_per_second = 5\n');
    expect(loadConfig(file).rate_limiting.max_spans_per_second).toBe(5);
    expect(error).toHaveBeenCalled();
  });

  it('a number written as a string in traccia.toml reads as a number, as in the Python SDK', () => {
    const config = loadConfig(writeToml('[tracing]\nsample_rate = "0.5"\n[rate_limiting]\nmax_queue_size = "4096"\n'));
    expect(config.tracing.sample_rate).toBe(0.5);
    expect(config.rate_limiting.max_queue_size).toBe(4096);
  });

  it('a traccia.toml number that is not a number is reported and falls back to the default', () => {
    expect(loadConfig(writeToml('[rate_limiting]\nmax_queue_size = "lots"\n')).rate_limiting.max_queue_size).toBe(5000);
    expect(error).toHaveBeenCalled();
  });
});

describe('unknown traccia.toml keys', () => {
  let dir: string;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-unknown-'));
    // mockClear: an earlier test's console.warn spy may still be installed, with its calls.
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
  });
  afterEach(() => {
    warn.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function load(body: string): ReturnType<typeof loadConfig> {
    const file = path.join(dir, 'traccia.toml');
    fs.writeFileSync(file, body);
    return loadConfig(file);
  }

  it('are named in one warning, and the rest of the file still applies', () => {
    const config = load('[tracing]\nsample_rate = 0.4\nsample_rat = 0.9\n[future]\nflag = true\n');
    expect(config.tracing.sample_rate).toBe(0.4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('tracing.sample_rat');
    expect(warn.mock.calls[0][0]).toContain('future');
  });

  it('do not include keys only the Python SDK reads, or anything under [governance]', () => {
    load(
      '[tracing]\nauto_start_trace = true\n[instrumentation]\ncrewai = true\nopenai_agents = false\n' +
        '[runtime]\nagent_name = "a"\n[governance]\nfail_mode = "open"\n',
    );
    expect(warn).not.toHaveBeenCalled();
  });
});

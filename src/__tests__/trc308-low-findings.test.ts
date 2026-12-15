/**
 * Regression tests for the TRC-308 review's low-severity findings (traccia-node#58).
 */

import { AxiosInstance } from 'axios';
import { govern, GovernOptions } from '../governance/govern';
import { DefiniteFailure, idempotencyKey } from '../governance/idempotency';
import { _resetPepStateForTests, _setPepHttpClientForTests } from '../governance/pep';
import { runIdentity } from '../config/runtime-config';
import * as spanContext from '../context/context';

jest.mock('../config/config', () => ({
  loadConfig: jest.fn(() => ({ tracing: { api_key: 'test-key', endpoint: 'https://app.traccia.ai/v1/traces' } })),
  findConfigFile: jest.fn(),
}));

/** Checks reserve any key they are sent. */
class IdemServer {
  checks: Array<Record<string, any>> = [];
  settles: Array<Record<string, any>> = [];

  client(): AxiosInstance {
    return {
      post: async (url: string, body: Record<string, any>) => {
        if (url.endsWith('/check')) {
          this.checks.push(body);
          const obligations: Record<string, unknown> = {};
          const idem = body.context?.idempotency || {};
          if (idem.key) obligations.idempotency = { key: idem.key, token: 'tok', window_s: 3600 };
          return { status: 200, data: { id: 'dec-idem', effect: 'allow', would_have: false, reasons: [], obligations } };
        }
        this.settles.push(body);
        return { status: 200, data: { ok: true } };
      },
    } as unknown as AxiosInstance;
  }

  outcomes(): string[] {
    return this.settles.filter((s) => s.idempotency).map((s) => s.idempotency.outcome);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function idemTool<F extends (this: any, ...args: any[]) => any>(name: string, fn: F, opts: Partial<GovernOptions> = {}) {
  return govern({ name, asType: 'tool', idempotent: true, ...opts })(fn) as (...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>;
}

const on = { agentId: 'a1', pepEnabled: true };

describe('TRC-308 low-severity findings', () => {
  let server: IdemServer;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(spanContext, 'getCurrentSpan').mockRestore();
    _resetPepStateForTests();
    server = new IdemServer();
    _setPepHttpClientForTests(server.client());
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('releases the outer key for a DefiniteFailure through a non-idempotent inner tool', async () => {
    const lookup = govern({ name: 'lookup', asType: 'tool' })(async (_args: { order: string }) => {
      throw new DefiniteFailure('not found');
    }) as (args: { order: string }) => Promise<void>;
    const checkout = idemTool('checkout', async (args: { order: string }) => {
      await lookup(args);
    });
    await runIdentity(on, async () => {
      await expect(checkout({ order: 'o1' })).rejects.toBeInstanceOf(DefiniteFailure);
    });
    expect(server.outcomes()).toEqual(['release']);
  });

  it('still holds the outer key for a DefiniteFailure through an idempotent inner tool', async () => {
    const lookup = idemTool('lookup', async (_args: { order: string }) => {
      throw new DefiniteFailure('not found');
    });
    const checkout = idemTool('checkout', async (args: { order: string }) => {
      await lookup(args);
    });
    await runIdentity(on, async () => {
      await expect(checkout({ order: 'o1' })).rejects.toBeInstanceOf(DefiniteFailure);
    });
    expect(server.outcomes()).toEqual(['release', 'unconfirmed']);
  });

  it('names no object key from the arguments in an unkeyable reason', async () => {
    const email = 'alice@example.com';
    let message = '';
    const notify = idemTool('notify', (_args: { recipients: Record<string, unknown> }) => {
      try {
        idempotencyKey();
      } catch (error) {
        message = (error as Error).message;
      }
    });
    await runIdentity(on, () => notify({ recipients: { [email]: new Map() } }));
    const reason: string = server.checks[0].context.idempotency.unkeyable;
    expect(reason).toMatch(/^recipients\[key\] /);
    expect(reason).not.toContain(email);
    expect(message).not.toContain(email);
  });

  it('refuses a generator function when it is wrapped', () => {
    expect(() => idemTool('send_batch', function* (args: { batch: string[] }) { yield* args.batch; })).toThrow('cannot be generators');
  });

  it('holds the key of a plain function that returned a generator: its body ran', async () => {
    const sendBatch = idemTool('send_batch', (args: { batch: string[] }) => (function* () { yield* args.batch; })());
    await runIdentity(on, async () => {
      await expect(sendBatch({ batch: ['a'] })).rejects.toThrow('cannot return generators');
    });
    expect(server.outcomes()).toEqual(['unconfirmed']);
  });
  it.each([
    ['no key types', {}],
    ['key types set', { keyTypes: { note: 'string' as const } }],
  ])('keys a positional call apart from one object that spells it out (%s)', async (_label, opts) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transfer = idemTool('transfer', (_first: any, _amount?: number) => 'ok', opts as Partial<GovernOptions>);
    await runIdentity(on, async () => {
      await transfer({ to: 'A' }, 10);
      await transfer({ args: [{ to: 'A' }, 10] });
    });
    const [positional, spelled] = server.checks.map((c) => c.context.idempotency.key as string);
    expect(positional).toMatch(/^idk1_/);
    expect(spelled).toMatch(/^idk1_/);
    expect(positional).not.toEqual(spelled);
  });
});

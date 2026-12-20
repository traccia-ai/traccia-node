/**
 * The built bundle keeps every exported Error subclass's class name. tsup emitted
 * `exports.X = class extends ...`, which leaves `X.name === ''`, so stack traces,
 * logs and `err.constructor.name` checks lost the class. Runs against dist/ (built by `pretest`).
 */
import * as fs from 'fs';
import * as path from 'path';

const sdk = path.join(__dirname, '../../dist/index.js');

describe('packaged error class names', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const exported: Record<string, unknown> = fs.existsSync(sdk) ? require(sdk) : {};
  const errorClasses = Object.entries(exported).filter(
    ([, value]) => typeof value === 'function' && (value as { prototype?: unknown }).prototype instanceof Error,
  ) as [string, new (...args: never[]) => Error][];

  test('the bundle is built and exports the governance errors', () => {
    expect(fs.existsSync(sdk)).toBe(true);
    expect(errorClasses.map(([name]) => name)).toEqual(
      expect.arrayContaining(['AgentBlockedError', 'IdempotencyRepeatError', 'DefiniteFailure']),
    );
  });

  test.each(errorClasses.map(([name, cls]) => [name, cls] as const))('%s keeps its class name', (name, cls) => {
    expect(cls.name).toBe(name);
  });

  test('an instance reports its class through constructor.name', () => {
    const { IdempotencyRepeatError } = exported as { IdempotencyRepeatError: new (m: string, o: object) => Error };
    expect(new IdempotencyRepeatError('m', { reason: 'idempotency_repeat' }).constructor.name).toBe('IdempotencyRepeatError');
  });
});

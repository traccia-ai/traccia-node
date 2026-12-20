/**
 * Canonical idempotency keys and the unconfirmed-error classifier: the shared vectors, then what
 * only Node can express. The table names mirror the Python SDK's tests/test_idempotency.py.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { Unkeyable, coerceKeyTypes, canonicalJson, deriveKey, idempotencyKey, isUnconfirmed, bindKey } from '../governance/idempotency';
import { markPositional } from '../governance/idempotency-key';
import { jsonSafe, safeStringify } from '../utils/json-safe';
import * as sdk from '../index';

const VECTOR_FILE = path.join(__dirname, 'fixtures', 'idempotency_vectors.json');
// The Python SDK checkout: TRACCIA_PY_DIR (absolute, or relative to this repo), else the sibling traccia-py.
const PYTHON_VECTOR_FILE = [process.env.TRACCIA_PY_DIR || path.join('..', 'traccia-py')]
  .map((dir) => path.resolve(__dirname, '..', '..', dir, 'tests', 'fixtures', 'idempotency_vectors.json'))
  .find((file) => fs.existsSync(file));
// sha256 of the shared vector file (LF line endings). Update it together with the Python copy.
const VECTOR_SHA256 = '7aba88e8ff7ed466ea0495c52bf10c2667fa1d7bfb4e7edc0859ee18dd4d2b1f';

interface Case {
  name: string;
  agent: string | null;
  tool: string;
  args: Record<string, unknown>;
  key_fields?: string[];
  key_types?: Record<string, 'string' | 'number' | 'boolean'>;
  extra?: unknown;
  canonical?: string;
  unkeyable?: boolean;
  python_only?: boolean;
  /** Keyed from positional arguments (a Python *args parameter named args). */
  positional?: boolean;
}

const VECTORS: { version: number; cases: Case[] } = JSON.parse(fs.readFileSync(VECTOR_FILE, 'utf8'));
const SHARED = VECTORS.cases.filter((c) => !c.python_only);

/** sha256 of a file, ignoring a CRLF checkout (git autocrlf) so Windows and CI agree. */
function fileSha(file: string): string {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const sha = (text: string) => 'idk1_' + createHash('sha256').update(text, 'utf8').digest('hex');

/** Turn the vector file's `$tag` objects into native JS values. */
function native(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(native);
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.some(([k]) => k.startsWith('$'))) {
    if (entries.length !== 1) throw new Error(`tag mixed with other keys: ${Object.keys(value).join(',')}`);
    const [tag, raw] = entries[0];
    if (tag === '$datetime') return new Date(raw as string);
    if (tag === '$float' && raw === 'nan') return NaN;
    if (tag === '$bigint') return BigInt(raw as string);
    // A Python Decimal reaches a Node tool as a JS number; they must key the same.
    if (tag === '$decimal') return Number(raw as string);
    throw new Error(`unknown tag ${tag}: ${String(raw)} in a shared vector`);
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of entries) out[k] = native(v);
  return Object.setPrototypeOf(out, Object.prototype);
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('vector file', () => {
  it('has the expected shape and pinned sha256', () => {
    expect(VECTORS.version).toBe(1);
    const names = VECTORS.cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of VECTORS.cases) expect('canonical' in c).toBe(!c.unkeyable);
    expect(SHARED.length).toBeGreaterThan(15);
    expect(fileSha(VECTOR_FILE)).toBe(VECTOR_SHA256);
  });

  const pythonCopy = PYTHON_VECTOR_FILE ? it : it.skip;
  pythonCopy('is identical to the Python copy (sibling checkout only)', () => {
    expect(fileSha(VECTOR_FILE)).toBe(fileSha(PYTHON_VECTOR_FILE!));
  });
});

describe('shared vectors', () => {
  test.each(SHARED.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    let args = native(c.args) as Record<string, unknown>;
    if (c.key_types) args = coerceKeyTypes(args, c.key_types);
    if (c.positional) args = markPositional(args);
    const extra = c.extra === undefined ? undefined : native(c.extra);
    const derive = () => deriveKey(c.agent ?? undefined, c.tool, args, c.key_fields, extra);
    if (c.unkeyable) {
      expect(derive).toThrow(Unkeyable);
    } else {
      expect(derive()).toBe(sha(c.canonical!));
    }
  });
});

describe('canonicalJson', () => {
  // Values the shared vectors cannot carry (bigint, -0, undefined, holes).
  test.each([
    ['-0', -0, '0'],
    ['a bigint past 2**53', { n: 9007199254740993n }, '{"n":9007199254740993}'],
    // JS writes 1e-7 where Python writes 1e-07: both spell small numbers out.
    ['-2.5e-10, in plain digits', -2.5e-10, '-0.00000000025'],
    ['a Date, to the millisecond', new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678)), '"2026-01-02T03:04:05.678Z"'],
    ['undefined in an object, dropped like JSON', { a: undefined, b: 1 }, '{"b":1}'],
    ['undefined in an array, as null', [undefined, 1], '[null,1]'],
    ['an own __proto__ key', JSON.parse('{"__proto__":1}'), '{"__proto__":1}'],
  ])('encodes %s', (_label, value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  const loop: Record<string, unknown> = {};
  loop.self = loop;
  test.each([
    ['NaN', NaN], ['a lone surrogate', 'a\uDC00b'], ['a Map', new Map()], ['a class instance', new (class Client {})()],
    ['a symbol key', { [Symbol('k')]: 1 }], ['a cycle', loop], ['a Date after year 9999', new Date('+010000-01-01T00:00:00.000Z')],
  ])('rejects %s', (_label, value) => {
    expect(() => canonicalJson(value)).toThrow(Unkeyable);
  });
});

describe('deriveKey', () => {
  // [label, args, keyFields, keys like: [args, keyFields]]
  test.each<[string, Record<string, unknown>, string[] | undefined, [Record<string, unknown>, string[]?]]>([
    ['top-level undefined, like a dropped null', { a: 1, b: null, c: undefined }, undefined, [{ a: 1 }]],
    ['an inherited field, never selected', Object.assign(Object.create({ inherited: 1 }), { a: 1 }), ['a', 'inherited'], [{ a: 1 }]],
    ['a required field the call lacks, left out', { to: 'a', cc: 'b' }, ['to', 'too'], [{ to: 'a', cc: 'b' }, ['to']]],
    ['an object literal from another realm', vm.runInNewContext('({ order_id: "o1" })'), undefined, [{ order_id: 'o1' }]],
  ])('keys %s', (_label, args, keyFields, like) => {
    expect(deriveKey('a1', 't', args, keyFields)).toBe(deriveKey('a1', 't', like[0], like[1]));
  });
});

describe('idempotencyKey', () => {
  it('throws outside an idempotent tool, nests and survives await', async () => {
    expect(() => idempotencyKey()).toThrow('outside an idempotent tool');
    await bindKey('outer', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await bindKey('inner', async () => {
        await Promise.resolve();
        expect(idempotencyKey()).toBe('inner');
      });
      expect(idempotencyKey()).toBe('outer');
    });
    const bad = new Unkeyable('client is Map');
    bindKey(bad, () => expect(() => idempotencyKey()).toThrow(bad));
  });
});

describe('safe JSON for span attributes and check input', () => {
  it('keeps plain JSON byte-identical, and encodes bigint and circular values instead of throwing', () => {
    const v = [{ a: 1, d: new Date(0), u: undefined }, 'é', null];
    expect(safeStringify(v)).toBe(JSON.stringify(v));
    expect(jsonSafe(v)).toBe(v);
    const loop: Record<string, unknown> = { n: 5n };
    loop.self = loop;
    expect(safeStringify([loop])).toBe('[{"n":"5","self":"[Circular]"}]');
    expect(jsonSafe(loop)).toEqual({ n: '5', self: '[Circular]' });
  });
});

describe('isUnconfirmed', () => {
  const coded = (props: Record<string, unknown>) => Object.assign(new Error('x'), props);
  const definite = (cause?: unknown) => new sdk.DefiniteFailure('declined', cause === undefined ? undefined : { cause });
  class Declined extends Error {}
  class MaybeSent extends Error {}
  const declined = (e: unknown) => e instanceof Declined;
  const maybeSent = (e: unknown) => e instanceof MaybeSent;

  // [label, error, unconfirmedOn, releaseOn, whether the key is held]. The rows mirror the Python SDK's table.
  test.each<[string, unknown, ((e: unknown) => boolean) | undefined, ((e: unknown) => boolean) | undefined, boolean]>([
    ["the tool's own error", new Error('card declined'), undefined, undefined, true],
    ['a refused fetch', Object.assign(new TypeError('fetch failed'), { cause: coded({ code: 'ECONNREFUSED' }) }), undefined, undefined, true],
    ['DefiniteFailure', definite(), undefined, undefined, false],
    ['a DefiniteFailure from another copy of the SDK', coded({ [Symbol.for('traccia.definiteFailure')]: true }), undefined, undefined, false],
    ['a group of DefiniteFailures, judged as itself', coded({ name: 'AggregateError', errors: [definite()] }), undefined, undefined, true],
    ['an error releaseOn accepts', new Declined('x'), undefined, declined, false],
    ['a promise from releaseOn, not a yes', new Declined('x'), undefined, (() => Promise.resolve(true)) as never, true],
    ['an error unconfirmedOn accepts below a DefiniteFailure', definite(new MaybeSent('sent')), maybeSent, undefined, true],
  ])('%s -> held %s', (_label, error, unconfirmedOn, releaseOn, expected) => {
    expect(isUnconfirmed(error, unconfirmedOn, releaseOn)).toBe(expected);
  });
});

it('takes the idempotency options on govern() only: observe() refuses them', () => {
  // @ts-expect-error idempotent is a govern() option
  expect(() => sdk.observe({ name: 't', asType: 'tool', idempotent: true })).toThrow(TypeError);
  expect(() => (sdk.observe as (o: unknown) => unknown)({ name: 't', asType: 'tool', keyExtra: () => 'x' })).toThrow(TypeError);
  expect(() => sdk.observe({ name: 't', asType: 'tool' })).not.toThrow();
});

/** The dashboard's idempotency settings applied per call (Python's ui_settings and effective_spec). */

import type { IdempotencyTools } from '../config/runtime-config';
// Used only inside functions: the decorator imports this module while it loads.
import { DEFAULT_IN_FLIGHT_WAIT_MS, resolveIdempotency } from '../instrumentation/decorator';
import { KeyType, Unkeyable } from './idempotency-key';
import type { IdempotencyConfig, IdempotencySource } from './pep';

type Settings = Readonly<Record<string, unknown>>;

// The dashboard's settings for a tool; any other key a newer server sends is ignored.
const UI_FIELDS = ['key_fields', 'scope', 'release_unconfirmed', 'key_types'] as const;

const warnedUi = new Set<string>();
// fn -> code config -> "name|settings" -> the config built from them
let uiSpecs = new WeakMap<object, Map<IdempotencyConfig | undefined, Map<string, IdempotencyConfig>>>();

/** @internal Forget the built configs and the warnings already logged. */
export function _resetUiSettingsForTests(): void {
  warnedUi.clear();
  uiSpecs = new WeakMap();
}

/** The dashboard's settings for tool `name`, matched as the server does: exactly, else trimmed and case-blind. */
export function uiSettings(tools: IdempotencyTools, name: string): Settings | undefined {
  if (tools.size === 0) return undefined;
  const exact = tools.get(name);
  if (exact !== undefined) return exact;
  const wanted = name.trim().toLowerCase();
  for (const [listed, settings] of tools) {
    if (listed.trim().toLowerCase() === wanted) return settings;
  }
  return undefined;
}

/** Log `message` the first time `tool` has `what` wrong. */
function warnUiOnce(tool: string, what: string, message: string): void {
  const once = JSON.stringify([tool, what]);
  if (warnedUi.has(once)) return;
  warnedUi.add(once);
  console.warn(`[traccia] idempotent tool '${tool}': ${message}`);
}

/** JSON with object keys sorted, so equal settings give equal text. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The code config with the dashboard's fields replacing it; settings the tool cannot take make it unkeyable. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildFromUi(code: IdempotencyConfig | undefined, ui: Settings, fn: any, name: string): IdempotencyConfig {
  const settings: Record<string, unknown> = { ...ui };
  if (Array.isArray(settings.key_fields) && settings.key_fields.length === 0) {
    delete settings.key_fields;
  }
  if (settings.release_unconfirmed != null && typeof settings.release_unconfirmed !== 'boolean') {
    warnUiOnce(
      name,
      'release_unconfirmed type',
      `the dashboard's release_unconfirmed is ${JSON.stringify(settings.release_unconfirmed)}, not true or false; it is ignored`,
    );
    delete settings.release_unconfirmed;
  }
  // A JSON null is not a setting: the code value applies.
  const given = <T>(field: (typeof UI_FIELDS)[number], codeValue: T): T =>
    settings[field] == null ? codeValue : (settings[field] as T);

  const releaseUnconfirmed = given('release_unconfirmed', code?.releaseUnconfirmed ?? false);
  let unconfirmedOn = code?.unconfirmedOn;
  if (unconfirmedOn && releaseUnconfirmed === true && settings.release_unconfirmed != null) {
    // The dashboard wins: a retry runs after an unclear failure, so nothing is held.
    warnUiOnce(
      name,
      'unconfirmedOn ignored',
      'the dashboard lets a retry run after an unclear failure, so its unconfirmedOn is ignored',
    );
    unconfirmedOn = undefined;
  }
  try {
    const config = resolveIdempotency(fn, {
      name,
      asType: 'tool',
      idempotent: true,
      keyFields: given<string[] | undefined>('key_fields', code?.keyFields),
      unconfirmedOn,
      releaseOn: code?.releaseOn,
      releaseUnconfirmed,
      idempotencyScope: given<'agent' | 'workspace' | undefined>('scope', code?.scope),
      keyExtra: code?.keyExtra,
      inFlightWaitMs: code?.inFlightWaitMs,
      keyTypes: given<Record<string, KeyType> | undefined>('key_types', code?.keyTypes),
    });
    if (config === undefined) throw new Error('the validator gave no config');
    // Missing key fields are checked per call (missingUiKeyField).
    return settings.key_fields != null ? { ...config, keyFieldsFromUi: true } : config;
  } catch (error) {
    const reason = `dashboard idempotency settings: ${error instanceof Error ? error.message : String(error)}`;
    warnUiOnce(name, reason, `${reason}; its calls cannot be keyed until the settings or the tool change`);
    const scope = settings.scope === 'agent' || settings.scope === 'workspace' ? settings.scope : (code?.scope ?? 'agent');
    const base: IdempotencyConfig = code ?? { releaseUnconfirmed: false, scope: 'agent', inFlightWaitMs: DEFAULT_IN_FLIGHT_WAIT_MS };
    return { ...base, scope, unkeyable: reason };
  }
}

/** Unkeyable when a required dashboard key field is missing, so a typo cannot make calls share a key. */
export function missingUiKeyField(
  config: IdempotencyConfig,
  material: Record<string, unknown>,
  tool: string,
): Unkeyable | undefined {
  if (!config.keyFieldsFromUi || !config.keyFields) return undefined;
  for (const field of config.keyFields) {
    if (field.endsWith('?') || Object.prototype.hasOwnProperty.call(material, field)) continue;
    const reason = `dashboard idempotency settings: key field '${field}' is not in this call`;
    warnUiOnce(tool, reason, `${reason}; its calls cannot be keyed until the settings or the tool change`);
    return new Unkeyable(reason);
  }
  return undefined;
}

/** The config a call uses and its source ('ui' when the dashboard lists the tool), cached per tool. */
export function effectiveSpec(
  code: IdempotencyConfig | undefined,
  ui: Settings | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: any,
  name: string,
): [IdempotencyConfig | undefined, IdempotencySource] {
  if (ui === undefined) return [code, 'code'];
  const fields: Record<string, unknown> = {};
  for (const field of UI_FIELDS) if (field in ui) fields[field] = ui[field];
  let cacheKey: string | undefined;
  try {
    cacheKey = `${name}|${stableJson(fields)}`;
  } catch {
    cacheKey = undefined; // cannot be written as text: build every call
  }
  const owner = typeof fn === 'function' || (fn !== null && typeof fn === 'object') ? (fn as object) : undefined;
  let perCode = owner === undefined ? undefined : uiSpecs.get(owner);
  const hit = cacheKey !== undefined ? perCode?.get(code)?.get(cacheKey) : undefined;
  if (hit) return [hit, 'ui'];
  const spec = buildFromUi(code, ui, fn, name);
  if (owner && cacheKey !== undefined) {
    if (!perCode) uiSpecs.set(owner, (perCode = new Map<IdempotencyConfig | undefined, Map<string, IdempotencyConfig>>()));
    let perName = perCode.get(code);
    if (!perName) perCode.set(code, (perName = new Map<string, IdempotencyConfig>()));
    perName.set(cacheKey, spec);
  }
  return [spec, 'ui'];
}

/**
 * Runtime policy enforcement combined with observability.
 */

import {
  ARG_NAMES,
  IDEMPOTENCY_OPTIONS,
  IDEMPOTENCY_SPEC,
  IdempotencyOptions,
  InternalObserveOptions,
  observe,
  ObserveOptions,
  resolveArgNames,
  resolveIdempotency,
  spanTypeOf,
} from '../instrumentation/decorator';
import { getAgentId, pepEnabled, runIdentity } from '../config/runtime-config';
import { governedRun } from './evidence';
import type { PolicyFailMode } from './fail-mode';
import { checkAgentStatus, GovernanceConfigError, localFailMode } from './policy';

export interface GovernOptions extends ObserveOptions, IdempotencyOptions {
  agentId?: string;
  /**
   * Overrides your Traccia setting for this run and the checks inside it, only when
   * Traccia gives no answer: 'open' allows, 'closed' blocks.
   */
  policyFailMode?: PolicyFailMode;
  /** @deprecated Omit to follow your Traccia setting, or use policyFailMode (true = 'open', false = 'closed'). */
  failOpen?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

function resolveGovernAgentId(explicit?: string): string | undefined {
  const override = explicit?.trim();
  if (override) return override;
  const fromInit = getAgentId()?.trim();
  if (fromInit) return fromInit;
  const fromEnv = process.env.TRACCIA_AGENT_ID?.trim();
  return fromEnv || undefined;
}

function createGovernWrapper(
  fn: AnyFn,
  options: GovernOptions,
  _defaultName: string,
): AnyFn {
  const { agentId, failOpen, policyFailMode, ...toolOptions } = options;
  const local = localFailMode(failOpen, policyFailMode, 'govern');
  const idempotency = resolveIdempotency(fn, toolOptions);
  const observeOptions: InternalObserveOptions = { ...toolOptions };
  for (const option of IDEMPOTENCY_OPTIONS) delete (observeOptions as Record<string, unknown>)[option];
  observeOptions[IDEMPOTENCY_SPEC] = idempotency;
  observeOptions[ARG_NAMES] = resolveArgNames(toolOptions);
  const observedFn = observe(observeOptions)(fn) as AnyFn;
  const agentName = observeOptions.attributes?.['agent.name'] as string | undefined;
  // A tool joins the governed run it is called in, unless it names its own agent or fail mode.
  const hasOverride = Boolean(agentId?.trim()) || failOpen != null || policyFailMode != null;
  const joinsRun = spanTypeOf(observeOptions) === 'tool' && !hasOverride;

  // Like enforceAndRun, returns a promise that rejects rather than throwing.
  const joinRun = (thisArg: unknown, args: unknown[]): Promise<unknown> => {
    try {
      return Promise.resolve(observedFn.apply(thisArg, args) as unknown);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const enforceAndRun = async (thisArg: unknown, args: unknown[]): Promise<unknown> => {
    const resolvedId = resolveGovernAgentId(agentId);
    if (!resolvedId) {
      throw new GovernanceConfigError(
        'No agentId on init, govern(), or TRACCIA_AGENT_ID. govern() needs one to check policies; ' +
          'use observe() for tracing only.',
      );
    }
    // Its own settings slot, so a nested run never sees or leaves behind another run's.
    const identity: Parameters<typeof runIdentity>[0] = {
      pepEnabled: true,
      pepFailMode: local,
      idempotencyTools: new Map(),
    };
    if (agentId?.trim()) identity.agentId = agentId.trim();
    if (agentName) identity.agentName = agentName;
    return await runIdentity(identity, async () => {
      // Inside the run, so the answer's settings are stored for it.
      await checkAgentStatus(resolvedId, { policyFailMode: local }, true);
      return governedRun(() => Promise.resolve(observedFn.apply(thisArg, args) as unknown));
    });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return function (this: any, ...args: any[]) {
    if (joinsRun && pepEnabled()) return joinRun(this, args);
    return enforceAndRun(this, args);
  };
}

/**
 * Observability plus runtime policy enforcement.
 *
 * Unlike observe(), govern():
 * 1. Polls agent status (lagged next-run breaker) before the function body.
 * 2. Turns on per-call policy checks for instrumented LLM clients and
 *    govern({ asType: 'tool' }) or observe({ asType: 'tool' }) functions (Spend Cap,
 *    Model Boundary, Loop Cap).
 *
 * A govern({ asType: 'tool' }) tool called inside a governed run joins it (no status check of
 * its own) unless it passes its own agentId, policyFailMode or failOpen. Outside a run, a
 * tool is a run of one call.
 *
 * `idempotent: true` (tools only, with a `name`) gives each call a key, read inside the tool
 * with `idempotencyKey()`; see IdempotencyOptions. A tool the dashboard's idempotency policy
 * lists is idempotent too, with the dashboard's settings replacing the matching options.
 *
 * Identity comes from init({ agentId }) or TRACCIA_AGENT_ID. Pass agentId here
 * only to override for one function in a multi-agent process.
 *
 * Deny throws AgentBlockedError. Reshape may swap the model on the in-flight
 * request. Observe/Warn in the dashboard still let the call proceed.
 *
 * When Traccia gives no answer (HTTP error, timeout), the policy fail mode applies:
 * your Traccia setting (Settings -> Policy Enforcement), else block. policyFailMode
 * 'open' or 'closed' overrides it for this run and the checks inside it, and only
 * then: a rejected API key, a block, a deny or a missing API key, endpoint or agent
 * ID always stops the call, as does an unanswered check of an idempotent tool. failOpen is
 * deprecated (true = 'open', false = 'closed').
 *
 * Works as a legacy (`experimentalDecorators`) or standard (TC39) method decorator.
 *
 * Requires a Traccia account (API key + endpoint). Tracing-only setups should
 * use observe() instead.
 */
export function govern(options: GovernOptions = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return function (
    target: any,
    propertyKey?: string | { kind?: unknown; name?: unknown },
    descriptor?: PropertyDescriptor,
  ): any {
    // TC39 decorator, called as (method, context); any other kind is refused, never left ungoverned.
    if (typeof target === 'function' && propertyKey !== null && typeof propertyKey === 'object') {
      if (propertyKey.kind === 'method') {
        const methodName = typeof propertyKey.name === 'string' ? propertyKey.name : '';
        return createGovernWrapper(target as AnyFn, options, methodName || options.name || 'method');
      }
      throw new TypeError(`govern() decorates methods and functions, not a ${String(propertyKey.kind)}`);
    }

    if (descriptor && typeof descriptor.value === 'function') {
      const originalMethod = descriptor.value as AnyFn;
      descriptor.value = createGovernWrapper(
        originalMethod,
        options,
        (typeof propertyKey === 'string' ? propertyKey : '') || options.name || 'method',
      );
      return descriptor;
    }

    if (typeof target === 'function' && !propertyKey && !descriptor) {
      const targetFn = target as AnyFn;
      return createGovernWrapper(targetFn, options, options.name || targetFn.name || 'function');
    }

    if (options.idempotent) {
      throw new TypeError('govern() with idempotent: true could not wrap this target');
    }
    return target;
  };
}

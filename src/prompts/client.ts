/**
 * HTTP client for prompt-runtime fetch.
 */

import axios, { AxiosInstance } from 'axios';
import { resolveClientCredentials } from '../config/client-config';
import { asSdkTraffic } from '../context/sdk-traffic';
import { DEFAULT_ENDPOINT } from '../exporter/http-exporter';
import { getTracer } from '../auto';
import { ISpan } from '../types';

const DEFAULT_RUNTIME_PATH = '/api/v1/prompt-runtime/prompts/{name}';

export class PromptFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromptFetchError';
  }
}

let httpClient: AxiosInstance = axios.create({ timeout: 5000 });

const PROMPT_API_BASE_KEY = Symbol.for('traccia.promptApiBase');

type PromptApiBaseHost = typeof globalThis & { [PROMPT_API_BASE_KEY]?: string };

/** One process shares the init() prompt API base across the separately bundled entry points. */
const host = globalThis as PromptApiBaseHost;

export function setPromptApiBase(base?: string | null): void {
  host[PROMPT_API_BASE_KEY] = base ? String(base).replace(/\/$/, '') : undefined;
}

export function getPromptApiBase(): string | undefined {
  return host[PROMPT_API_BASE_KEY];
}

export function _setHttpClientForTests(client: AxiosInstance): void {
  httpClient = client;
}

export function _resetHttpClientForTests(): void {
  httpClient = axios.create({ timeout: 5000 });
  delete host[PROMPT_API_BASE_KEY];
}

export function deriveBaseUrl(tracesEndpoint: string): string {
  const url = new URL(tracesEndpoint);
  return `${url.protocol}//${url.host}`;
}

export function resolveCredentials(opts?: {
  apiKey?: string;
  endpoint?: string;
  promptApiBase?: string;
}): { apiKey: string; baseUrl: string } {
  const resolved = resolveClientCredentials({ apiKey: opts?.apiKey, endpoint: opts?.endpoint });
  const apiKey = resolved.apiKey || '';
  const traces = resolved.endpoint || DEFAULT_ENDPOINT;
  if (!apiKey) {
    throw new PromptFetchError(
      'Traccia API key not found. Call init({ apiKey }) or set TRACCIA_API_KEY before loadPrompt.',
    );
  }
  let base =
    opts?.promptApiBase ||
    getPromptApiBase() ||
    process.env.TRACCIA_PROMPT_API_BASE ||
    undefined;
  if (!base) {
    base = deriveBaseUrl(traces);
  }
  return { apiKey, baseUrl: base.replace(/\/$/, '') };
}

export async function fetchPromptRuntime(
  name: string,
  opts?: {
    label?: string | null;
    version?: number | null;
    apiKey?: string;
    endpoint?: string;
    promptApiBase?: string;
    timeout?: number;
  },
): Promise<{ payload: Record<string, unknown>; etag?: string }> {
  if (opts?.label && opts?.version != null) {
    throw new Error('Pass label or version, not both');
  }
  const { apiKey, baseUrl } = resolveCredentials({
    apiKey: opts?.apiKey,
    endpoint: opts?.endpoint,
    promptApiBase: opts?.promptApiBase,
  });
  const params: Record<string, string | number> = {};
  if (opts?.version != null) {
    params.version = opts.version;
  } else {
    params.label = opts?.label || 'production';
  }
  const url = `${baseUrl}${DEFAULT_RUNTIME_PATH.replace('{name}', encodeURIComponent(name))}`;

  const doFetch = async (span?: ISpan) => {
    if (span) {
      span.setAttribute('span.type', 'TOOL');
      span.setAttribute('http.method', 'GET');
      span.setAttribute('http.url', url);
      try {
        const parsed = new URL(url);
        span.setAttribute('http.host', parsed.host);
        span.setAttribute('http.path', parsed.pathname);
      } catch { /* relative */ }
    }
    try {
      const resp = await asSdkTraffic(() =>
        httpClient.get(url, {
          params,
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          timeout: opts?.timeout ?? 5000,
          validateStatus: () => true,
        }),
      );
      if (span) span.setAttribute('http.status_code', resp.status);
      if (resp.status === 404) {
        throw new PromptFetchError(`Prompt '${name}' not found`);
      }
      if (resp.status >= 400) {
        const detail =
          typeof resp.data === 'string'
            ? resp.data.slice(0, 200)
            : JSON.stringify(resp.data).slice(0, 200);
        throw new PromptFetchError(`Prompt fetch failed (${resp.status}): ${detail}`);
      }
      return {
        payload: resp.data as Record<string, unknown>,
        etag: resp.headers?.etag as string | undefined,
      };
    } catch (err) {
      if (err instanceof PromptFetchError) throw err;
      throw new PromptFetchError(`Failed to fetch prompt '${name}': ${String(err)}`);
    }
  };

  try {
    const tracer = getTracer('prompts');
    return await tracer.startActiveSpan(
      'http.client',
      async (span: ISpan) => {
        try {
          return await doFetch(span);
        } finally {
          span.end();
        }
      },
      { attributes: { 'span.type': 'TOOL' } },
    );
  } catch (err) {
    if (err instanceof PromptFetchError) throw err;
    return doFetch();
  }
}

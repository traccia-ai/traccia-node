# Changelog

All notable changes to the Traccia SDK for TypeScript (`npm install @traccia/sdk`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/). Dates are the npm publish date (UTC). Only versions published to npm are listed.

## [Unreleased]

### Added
- OpenAI `chat.completions.create` and Anthropic `messages.create` calls whose client points at the Traccia Gateway (`https://gateway.traccia.ai`, or a self-hosted gateway set with `init({ gatewayUrl })` or `TRACCIA_GATEWAY_URL`) are left to the Gateway, which records and checks them. Before, the SDK also recorded its own span and ran its own policy check, so each call appeared twice and was checked twice. The SDK now sends such a call with `traceparent` / `tracestate` from the current span and the run's session, user and environment as `traccia_*` baggage, so the Gateway's span sits inside your trace. Inside a run (a current span), these calls still count towards the run's guardrail summary, with the request and reply details (streamed replies included) the SDK's own span would have carried, so its missing and detected categories (a provider content filter, for example) are the same as for a direct call. A finding from such a call is listed on the run's root span and points at the span the call was made in, since the call has no SDK span of its own; a call made outside any run has no summary of its own. Only the Gateway's checks apply to these calls: SDK-only policies that read the call's prompt or retrieved context, such as Prompt Pin, no longer run on them. A policy block now comes back as the Gateway's HTTP error from the provider client, not `AgentBlockedError`. OpenAI Responses and Gemini Interactions calls are unchanged, since the Gateway does not proxy them
- `init({ exitFlushTimeoutMs })` sets how long exporting may take when the process ends without `stopTracing()` (default 5000 ms). Exporters can implement the optional `setExportDeadline(deadline)` to be bounded by it; the SDK's OTLP and HTTP exporters do

### Fixed
- Groq calls with no reported usage now estimate output tokens using the same mixed-script heuristic as policy prompt estimates, preserving the existing character floor. Previously Han and kana output was undercounted by the character-only estimate. The span and settlement continue to share their estimate, and actual provider usage still takes precedence.
- Every span carries `session.id` and `user.id`, read when the span starts, and `setSessionId()` / `setUserId()` called after `init()` apply to the spans that start after the call. Before, both ids were only resource attributes fixed by `init()`, so the dashboard, which reads a trace's session from its spans, showed no session, and the setters changed nothing sent to Traccia (only the file exporter read them again). Ids passed as span attributes are kept
- Spans are exported when a process ends without calling `stopTracing()`. A script or job that finished normally exited before the 5-second batch timer fired, so its spans were lost; the SDK now flushes and shuts down on `beforeExit`. The SDK's exporter ends that export, retries included, within `exitFlushTimeoutMs`, so an unreachable endpoint cannot hold the process open; the SDK never calls `process.exit()`, so the app's own `beforeExit` work still finishes and the process exits with its `process.exitCode`. A custom exporter without `setExportDeadline()` is waited for on its own timeouts. On SIGINT/SIGTERM it flushes (for up to `exitFlushTimeoutMs`, or until a second signal) and then terminates by that signal, unless the app has its own handler for it, which then decides when to exit and keeps tracing open for spans made while it drains. That ownership lasts for that shutdown only: after the app removes its handler, the next signal terminates again. The SDK checks for the app's handlers when the signal arrives, so a `process.once()` handler counts too, but a second signal after it has fired terminates the process, as it would without the SDK. Before, the SDK's signal handler kept the process running after the flush. Concurrent `stopTracing()` calls tear down once, and the exit hooks act on the current provider after a `stopTracing()` and a new `init()`. `process.exit()` and frozen serverless runtimes skip `beforeExit`, so those apps still need to `await stopTracing()`
- OpenAI Agents SDK runs are one trace with the Agents hierarchy (TRC-294). The integration opens one Traccia root span per Agents trace (named after the workflow, inside your active span when there is one) and parents each agent, tool, generation and handoff span to its Agents parent. Before, every span started with no parent unless a Traccia span happened to be active, so a run with no enclosing span was split into one trace per span. Spans also keep the attributes they start with (`agent.span.type`, `agent.name`, `agent.tool.name`, `llm.model`, guardrail names), which were dropped
- OpenAI Agents SDK spans start and end at the times the Agents SDK recorded (`startedAt`, `endedAt`). The Agents SDK delivers span events to processors without waiting for them, after the processors registered before Traccia, so they could be timed late. A span whose events arrive after its trace or parent ended still joins that trace. A span whose parent's start event is delayed waits for it (up to 5 seconds, or until `forceFlush()` or `shutdown()`) and is then placed under that parent, or under the trace root if the parent never starts; a span whose end event arrives before its start is ended when it starts. A span whose parent is itself waiting keeps waiting as long as that parent does, so both are placed once the parent's own parent starts. A span that waited keeps the times its events arrived, for any time the Agents SDK left out. When the Agents SDK leaves out one of a span's two times, the span lasts as long as the time between its start and end events, so a recorded start is never paired with an event time. Each span records `agents.trace_id`, `agents.span_id` and `agents.parent_id`, and the root span records `agents.group_id` when set
- `tracer.startSpan()` takes `startTimeNs` and `span.end()` takes an end time (epoch nanoseconds) for spans that record work timed elsewhere. A span never ends before it starts. A span started at a given time sends OpenTelemetry the end time Traccia records, also when `end()` is called without one, so the two cannot disagree after a system clock change
- `init()` called again while a first `init()` is still setting up now waits for it and returns the fully configured provider, instead of one with only some of its span processors (no exporter yet). `isTracingStarted()` is true only once setup has finished
- A failed `init()` (for example a pricing or config error) no longer leaves the SDK marked as started with a partial provider that every later `init()` returned. The processors it added are removed and shut down, its sampler, client credentials, cost resolver, governance overrides (`statusCheckEndpoint`, `postBlockEndpoint`, `statusCacheTtlSeconds`, `policyFailMode`) and prompt settings are restored, so a retry with defaults no longer uses the failed attempt's endpoints, and the next `init()` sets up again. Calls waiting on the failed setup reject with its error
- `init()` called while `stopTracing()` is in progress waits for the stop and starts a fresh provider, instead of returning the one being shut down. `stopTracing()`, or the SIGTERM/SIGINT hook, called while `init()` is setting up waits for it to finish, then stops
- A `stopTracing()` whose shutdown fails (for example an exporter throwing on shutdown) still clears the stopped provider and marks tracing stopped, then rejects with the error. Before, the SDK stayed marked as started, and the next `init()` returned the stopped provider, which dropped every span
- Calls without provider usage count each Chinese character and Japanese kana when tokens are estimated. Before, the text was split at spaces, so a whole Chinese or Japanese paragraph counted as a few tokens and `llm.cost.usd` came out close to zero
- The prompt size sent with a policy check counts each Chinese character and Japanese kana too, so a Spend Cap policy sees a realistic estimate for that text. It is now the larger of that count (other text counts by word) and characters / 4. Before, it was always characters / 4, about a quarter of the characters in a Chinese or Japanese prompt
- A guardrail flag given as text is read by its meaning: `guardrail.triggered` or `agent.guardrail.triggered` set to `"false"`, `"0"`, `"no"`, `"off"` or an empty string is now not triggered. Before, any non-empty text counted as triggered. `agent.guardrail.triggered: false` is also kept; before, it was dropped in favour of `guardrail.triggered`, and the finding's status was `present` instead of `not_triggered` when that was missing
- Guardrail detection matches `span.type` and `agent.span.type` in any case, so spans marked `GUARDRAIL`, `LLM` or `TOOL` are no longer missed. The SDK's own HTTP client, Express, Fastify and prompt-fetch spans are marked `TOOL` too, but are plain requests, so they still do not count as tool use
- Agent IDs with characters such as `/`, `?` or `#` are encoded in the agent status and block URLs, including custom `statusCheckEndpoint` and `postBlockEndpoint` templates. Before, `bot?v=2` or `bot#1` asked for the wrong URL
- A slow background prompt refresh no longer overwrites a newer prompt fetched with `loadPrompt({ forceRefresh: true })`, or refills the cache after `resetPromptCache()`. Before, later `loadPrompt()` calls could serve the old prompt as fresh

## [0.1.24] - 2026-12-23

### Added
- `init({ checkOutboundHttp: true })` (or `TRACCIA_CHECK_OUTBOUND_HTTP=1`) checks every `fetch()` sent inside `govern()` against your policies before it is sent, so an Environment Boundary policy can stop an agent outside production from calling a production URL. Each redirect hop is checked: redirects are followed hop by hop, and credentials are not forwarded to another origin. A request with `redirect: 'manual'` or `'error'` is checked once. A deny throws `AgentBlockedError` and a held approval `ApprovalPending` before anything is sent. The SDK's own requests to Traccia (policy checks, settle, OTLP export, prompt and eval runtime) are not checked; your code's requests are, even to the Traccia host. Off by default

### Changed
- After a policy check, the SDK sends the check's `reservation_id` back when it settles the call, so Traccia adjusts the reservation that check made

### Fixed
- With no API key, `init()` no longer sends spans to Traccia. Before, it posted them to `https://api.traccia.ai` with no `Authorization` header (also with `useOtlp: false`), so prompt and completion text left the machine and the export failed. Now traces stay local (console or file exporter, if enabled) and one warning says how to set `TRACCIA_API_KEY`. A custom endpoint, such as a local collector or Jaeger, still gets spans without a key
- A `maxSpansPerSecond` below 1 no longer drops every span

## [0.1.23] - 2026-12-18

### Added
- Idempotent tools: `govern({ asType: 'tool', idempotent: true })` gives each call a stable key built from the agent, the tool name and its arguments (narrow it with `keyFields`, `keyTypes` and `keyExtra`; share it across agents with `idempotencyScope: 'workspace'`). With an Idempotency Required policy in Block, a repeat of a finished call throws `IdempotencyRepeatError` (`alreadyDone` is true), a repeat while the first call is still running waits up to `inFlightWaitMs` and is then denied as in flight, and a repeat after a failure that may have happened is held until someone clears it in Traccia. The idempotency options are taken by `govern({ asType: 'tool', ... })` only; `observe()` throws `TypeError` on them
- `idempotencyKey()` returns the running call's key. Pass it downstream (for example as a payment provider's `Idempotency-Key`) so a duplicate is dropped there too. An approval webhook carries the same key as `idempotency_key`
- Throw `DefiniteFailure` from a tool, or return `true` from `releaseOn`, when a call surely did not happen, so a retry runs at once. `releaseUnconfirmed: true` lets any retry run with the same key
- Inside a `govern()` run, a tool the dashboard's Idempotency Required policy lists is idempotent with the dashboard's settings (key fields, scope, key types, retry after an unclear failure), which win over the tool's own; code-only options (`keyExtra`, `releaseOn`, `unconfirmedOn`, `inFlightWaitMs`) are kept. A dashboard key field missing from a call makes it unkeyable (logged once per tool). The status request sends `X-Traccia-Caps: idempotency_tools`
- A tool marked idempotent in code says so in its check (`in_code`) and span (`tool.idempotent_in_code`), so a policy with no tool list keeps judging it

### Changed
- A `govern({ asType: 'tool' })` tool called inside a `govern()` run joins it (agent, fail mode, dashboard settings) instead of checking the agent status again, unless it sets its own `agentId`, `policyFailMode` or `failOpen`
- `checkAgentStatus()` called by your code no longer changes the dashboard settings of the run it is called in

### Fixed
- `observe({ skipArgs })` now keeps the named arguments out of the `function.args` span attribute; it was ignored, so tokens and PII were recorded. A name matches a parameter name read from the function's source (a listed `...rest` drops all it collects) or a top-level key of a plain-object argument. Destructured parameters, nested keys and minified names are not matched

## [0.1.22] - 2026-11-28

### Added
- Groq (`groq-sdk`) chat completions are traced. `init()` patches `client.chat.completions.create` for regular and streaming calls; `wrapGroqChatCompletionsCreate()` wraps a client by hand when auto-patching is off. `create()` keeps `.withResponse()` and `.asResponse()`
- A streamed Groq call's span stays open until the stream is read to the end (recording the full completion and token usage), stopped early (recording the text so far), aborted, or garbage collected. An abort is marked `aborted` and ends the span right away; like an error, it releases the governance reservation if nothing was received yet, and is otherwise charged an estimate of what was received. An abort or error mid-stream keeps the text received so far. Settlement runs as the agent that made the call
- A Groq stream dropped without being finished (garbage collected) has its request aborted, so Groq stops generating it, and is charged its reservation unless Groq reported usage. A loop stopped with `break` still settles an estimate of what was streamed
- A Groq call settled from an estimate (no usage reported) is priced locally like reported usage, so a `pricingOverride` applies to it. Its span records the same estimated token counts, with `llm.usage.source` `estimated`, so the cost processor gives it the settled cost and the token counter leaves it alone. A call charged its reservation instead (dropped, or open at shutdown) records the estimate too once any of its response was read: the span shows the tokens observed and their cost, while the Spend Cap is charged the reservation because how much Groq generated is unknown. Likewise a call released for failing before any output (an HTTP 400) shows the cost of its estimated prompt on its span, while nothing is charged
- `stopTracing()` settles Groq calls still in flight (open streams, requests not yet returned), and stops those with a governance reservation so Groq stops generating what it is charged for; an ungoverned call's span ends, but its stream or request goes on, and a stream is stopped once the app drops it. They are charged their reported usage, or their reservation when it is unknown, within `stopTracing(timeoutMs)` (10 seconds by default), which also bounds the wait for background settles. Their spans end with `llm.interrupted` set to `shutdown`. A call whose policy check is still pending is settled once the check decides, without holding back the request. A `stopTracing()` called while one is in progress returns that one's promise
- The SIGTERM/SIGINT listener `init()` registers stops no Groq call, since the app keeps running after the signal (often draining its own work): it waits up to 10 seconds for calls in flight to finish, which then settle as usual, and settles the ones still open then at their reported usage or reservation without stopping them; their later end records nothing more, and a stream among them is stopped once the app drops it. A call whose policy check is still pending then is waited for up to 1 second more, so its span ends before the tracer is shut down. It also shuts down the tracer provider in use, not the first one `init()` created, and waits for a `stopTracing()` already in progress instead of starting its own shutdown. A provider is shut down once, whichever of them gets there first
- A second iterator of a Groq stream already being read (another `[Symbol.asyncIterator]()`, `tee()` or `toReadableStream()`), which groq-sdk refuses with a "consumed stream" error, no longer ends the call: the first iterator's outcome is recorded and settled. Neither does closing an iterator or cancelling a `ReadableStream` before any read, which leaves groq-sdk's stream to be read in full; a stream nobody reads is still ended when garbage collected or at shutdown

### Fixed
- A governance settle uses the API key, endpoint and agent its policy check used. A call settled during or after `stopTracing()`, which clears the `init()` credentials, is no longer skipped when those were the only credentials
- The agent enricher prices a span the cost processor left unpriced with the span's `llm.vendor` and cached input tokens, as the cost processor does, so a Groq span is never priced at another provider's rate

## [0.1.21] - 2026-11-21

### Added
- `traccia-ts pricing:status` shows the LiteLLM commit the prices were built from, and cost spans record it as `llm.pricing.source_ref`

### Changed
- Requires Node.js 18.19 or newer (`engines` was `>=16.0.0`). Node 18, 20, 22 and 24 are tested
- `traccia-ts pricing:refresh` downloads Traccia's reviewed pricing snapshot (the file the SDK ships, from traccia-py `main`) when the Traccia platform is unavailable, or always with `--source upstream`, instead of LiteLLM's raw price list. A download that fails the sanity check (too few models, key models unpriced, a price that is not a finite number of 0 or more) is not saved, and a platform response with no models or an invalid price falls back to that snapshot. Models LiteLLM no longer lists keep their last known price, as in the bundled snapshot
- Bundled prices are the same as the Python SDK's: built from LiteLLM commit `6245f94` (5,320 models). They are refreshed and reviewed in each release instead of being downloaded while the release is built
- Updated `axios` to 1.21 and `zod` to 4.6.7
- The npm package no longer includes the test files

### Fixed
- OpenAI Responses spans record the response text as `llm.completion` and a `llm.finish_reason` (TRC-282). The text was read from the wrong level and type of `output`, so a real response (a `message` item holding `output_text` parts) recorded no completion. `llm.completion` now matches the SDK's `response.output_text`, or the refusal text when the model only refused, for streamed and non-streamed calls. `llm.finish_reason` uses the Chat Completions values: `stop`, `tool_calls` when the response ends with a function or custom tool call, `length` when `max_output_tokens` cut it off, and `content_filter`, which now reaches the provider content-filter guardrail finding as it does for Chat. Failed, cancelled and in-progress responses get no finish reason; `llm.response.status` still records them
- Anthropic spans record the response text as `llm.completion`, the attribute the trace view reads (TRC-282). Before, it was only in `llm.response`, so Anthropic spans showed no output. All text blocks are joined (an answer with citations arrives as several), matching what a stream records. `llm.response` is still set, as a deprecated alias of `llm.completion`; Anthropic's finish reason stays in `llm.stop_reason`
- The `traccia.toml` that `traccia init` writes no longer says a root trace is auto-started on init: the Node SDK never does that, each top-level call is its own trace, and `runWithAutoTrace()` groups calls. `auto_start_trace` (read only by the Python SDK) now defaults to `false` there, matching the Python SDK
- The ES module builds load: `import { init } from "@traccia/sdk/auto"` (and `"@traccia/sdk"`) in an app with `"type": "module"` threw `Dynamic require of "@opentelemetry/resources" is not supported` on import, so only `require()` worked. The ES module bundles now get a real `require` (from `createRequire(import.meta.url)`), so the dependencies and optional provider SDKs the source loads with `require()` resolve as in the CommonJS build
- A policy `clamp_max_tokens` now sets the token cap the provider API takes: `max_output_tokens` for OpenAI Responses and in Gemini's `generation_config`, `max_completion_tokens` or `max_tokens` (whichever the request used) for OpenAI Chat, `max_tokens` for Anthropic. It used to always add `max_tokens`, which Responses and Gemini reject and which left an existing cap untouched. The policy check also sees that cap. Chat requests without a cap get `max_completion_tokens`, since OpenAI reasoning models reject `max_tokens`
- `forceFlush()` and `shutdown()` wait for a span export that is already running (TRC-279). Before, if the background timer had taken the last spans off the queue and was still sending them, `forceFlush()` returned at once and `shutdown()` could close the exporter before that export finished, so those spans could be lost on exit. `forceFlush(timeout)` now also returns at the deadline when an export hangs, instead of waiting for it

## [0.1.20] - 2026-11-03

### Changed
- **Policy checks block by default when Traccia gives no answer** (TRC-342). A `govern()` status check or policy check that times out, fails to connect, gets a 5xx or gets an invalid answer now follows your policy fail mode from Traccia (**Settings → Policy Enforcement**, organization or workspace), and blocks when none is set. Before, it allowed the call unless `failOpen: false`. To keep calls running during an outage, choose Allow in that setting, or pass `init({ policyFailMode: 'open' })`
- The setting arrives with the agent-status answer at the start of each run and with each policy check, with no extra requests. It is kept for 10 minutes after the last answer that carried it. A newer setting wins over an older, slower answer; an answer without the fields keeps the current setting
- A 401/403 from Traccia throws `AgentBlockedError` (`invalid_api_key` / `permission_denied`) whatever the fail mode, and refuses checks already on their way
- A missing API key, endpoint or agent ID under `govern()` or `checkPolicy()` throws `GovernanceConfigError` (a subclass of `AgentBlockedError`) instead of allowing the call
- A decision without a valid `effect` and boolean `would_have` counts as no answer
- The agent-status cache is keyed by API key, endpoint and agent, so two keys or endpoints with the same agent ID never share a status
- An agent-status answer without a known status (`allowed`, `soft_block`, `hard_block`) counts as no answer. Before, a missing or unknown status was treated as allowed
- After a 401/403 for a key, its cached agent statuses (for every agent) are not reused: the next run asks Traccia again
- Calling `init()` again forgets the remembered fail mode and applies that call's override, but keeps any 401/403 rejection, so a check sent before the rejection stays refused. Tracing is not re-initialized
- No more prefix matching: a model name that matches no pricing key after the steps above (for example a fine-tuned `gpt-4o-mini-ft-…`) gets no cost instead of the price of a model whose name it starts with

### Deprecated
- `govern({ failOpen })` and `checkAgentStatus(id, { failOpen })`. `true` means `policyFailMode: 'open'` and `false` means `'closed'`. Omit it to follow your Traccia setting. Passing both with different values throws

### Added
- `init({ policyFailMode: 'open' | 'closed' })` and `govern({ policyFailMode })`: a local override used only when Traccia gives no answer. It never overrides a rejected key, a block, a deny or a configuration error. `policy_fail_mode` in `[governance]` of `traccia.toml` works too. `GovernanceConfigError` and the `PolicyFailMode` type are exported
- The remembered setting is shared across the SDK's separately bundled entry points in one process
- Local cost estimates match pricing keys the same way as the Python SDK and the platform. Names match on their base name, without the provider path (`groq/openai/gpt-oss-120b`, `models/gemini-2.5-flash`), a Bedrock region (`us.`), or a date or `-latest` suffix. When several providers list the model, the span's `llm.vendor` price wins (its key for the exact dated version first: `azure/o1-mini-2024-09-12` over `azure/o1-mini`), then the shortest key
- Spans record `llm.pricing.match_kind` (`exact` or `base`) and `llm.pricing.provider` next to `llm.pricing.model_key`
- `CostResolver.compute()`, `computeDetailed()`, and `matchPricingModelKey()` take an optional `vendor`. `computeDetailed()` also returns the match
- `PriceMatch.ambiguous` is true when the vendor did not settle which of several providers' keys was used
- `enforceLlmCall()` takes an optional `vendor` and sends it with the policy check, so Spend Cap uses that provider's price. The OpenAI, Anthropic and Gemini integrations pass it

### Fixed
- The API key and endpoint passed to `init()` are now used by policy checks, `govern()` status checks, prompts and evals, not only by tracing. Before, policy checks were skipped with `missing_credentials` and `loadPrompt` threw `PromptFetchError` unless the key was also in the environment or a config file. Arguments passed to a single call still take priority
- With an API key but no endpoint, policy checks now go to the default endpoint that traces use, instead of being skipped
- Model ids with an organisation prefix (`openai/gpt-oss-120b`, `qwen/qwen3-32b` on Groq) get a cost. They previously matched no pricing key
- A model listed by several providers is priced at the calling provider's rate
- Gemini calls (`llm.vendor` `google_gemini`) are priced at the Gemini API rate instead of Vertex AI's. A vendor matches its pricing provider family (`bedrock` also covers `bedrock_converse`), with aliases where the names differ (`google_gemini` is `gemini`)
- A dated model name uses its own dated price when the pricing table has one
- `sampleRate` now controls which traces are exported (TRC-276). Before, it had no effect and every trace was exported. Children follow their parent's decision, and tracers use the SDK's own provider, so a re-init or an app's own OpenTelemetry setup no longer bypasses sampling. The `sampler` option of `BatchSpanProcessor` is deprecated
- Freshness Guard evidence (recent reads and retrievals sent with policy checks) belongs to one run: one top-level `govern()` call, with nested calls joining it (TRC-289). Two runs under the same parent trace, or two agents or keys, no longer share it, so a write cannot look fresh because of another run's read

## [0.1.19] - 2026-10-21

### Added
- `traccia-ts eval` matches `traccia eval`: same flags, `summary.json`, and exit codes. Exit 0 with no pass-rate bar is Execution Only. `--max-drop 0.05` is five percentage points. Cost and latency caps are relative (`0.2` is 20 percent). A summary path that cannot be created returns exit 5.
- `local:` scorers have no definition hash, so `--max-drop` ends in `scorer_definition_unhashed`. A scorer selected by id is grouped under the name on its result.
- Each Jev question is its own gate, named `{scorer}:{question}`.
- `traccia-ts eval` sends provider API keys from the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`, `GROQ_API_KEY`, `TYPESAFE_API_KEY`, or `TRACCIA_PROVIDER_KEYS`) and does not write them into the summary.
- Task cost includes priced provider child spans on the SDK tracer provider. The packaged CLI and a task that imports the public SDK share one tracer, so that cost is counted.
- `createExperiment` retries a 5xx. The client-generated experiment id makes the retry safe.
- `evaluate()` keeps scorer `status`. An execution error stays `status: error` with no score, including remote platform scorers. Task cost is separate from judge cost.

### Changed
- Passing `prompt` without a version or label still attaches production. The next SDK release removes that default. `traccia-ts eval` requires `--prompt` with `--prompt-version` or `--prompt-label`.

### Fixed
- With `redactPii: true`, span events, exceptions, arrays, and nested values are redacted before export. A nested value inherits its parent key, so `{ result: { answer: ... } }` is redacted in the default mode. `redactAllStrings` is honored, and error status text is scrubbed.
- Span logging runs after redaction, so `enableSpanLogging: true` does not print the original values.
- OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages `create` calls are traced and governed. A stream stays open until it is consumed, closed, or errors, and `chat.completions.parse()` keeps `_request_id`. The published package does not bundle `openai` or `@anthropic-ai/sdk`, so the patch applies to the copy the application loads.
- The default trace endpoint is `https://api.traccia.ai/v2/traces`.
- `package.json` license is Apache-2.0, matching the LICENSE file.

## [0.1.18] - 2026-10-08

### Added
- `ApprovalPending` is raised when Refund Guard or Purchase Guard holds a tool for a person. It is not `AgentBlockedError`. Catch it, do not run the tool, and do not retry the check. `pendingToolResult()` is a normal tool result for frameworks that retry raised errors

## [0.1.17] - 2026-10-03

Includes the changes tagged `v0.1.15` and `v0.1.16` on GitHub, which were never published to npm.

### Added
- `govern()` tool checks send the last read timestamp (`as_of` or `updated_at`) remembered from an earlier tool result, for Freshness Guard
- `govern()` tool checks send `context.customer_id` when tool arguments include a customer id, for Unique Customer Cap
- `govern()` LLM checks send retrieval evidence only from real `traccia.retrieval.*` span attributes (presence, and chunk count when recorded)
- Prompt name, label, and version id stamped at `LoadedPrompt.compile` are attached to the following LLM policy check, for Prompt Pin
- `evaluate()` keeps per-question scores and the `unsure` flag from the Jev Decision scorer on each experiment cell
- Local cost estimates price `llm.usage.cache_read_tokens` and `llm.usage.cache_write_tokens` at the model's cache read and cache write rates. `llm.usage.prompt_tokens` is treated as uncached input
- `llm.pricing.cache_fallback` is set to `true` when a model has no cache rate and those tokens were priced at the input rate
- `CostResolver.computeDetailed()` returns the cost and whether a cache fallback was used. Pricing tables accept `cacheReadCost` and `cacheWriteCost`, read from LiteLLM `cache_read_input_token_cost` and `cache_creation_input_token_cost`

### Fixed
- Model names without a provider prefix match provider-prefixed catalog keys (`grok-4.7` matches `xai/grok-4.7`) before prefix matching, so a shorter key such as `grok-4` no longer wins
- Agent enricher matches Python: `agent.span.type` of `generation` is an LLM span, and `agent.tool.name` or `function` is a tool. `http.url` alone does not make a tool span

## [0.1.14] - 2026-09-07

### Added
- Per-call policy check under `govern()` (`src/governance/pep.ts`): `POST /api/v1/policy/check` on instrumented LLM and tool spans (Spend Cap, Model Boundary, Loop Cap). Optional `checkPolicy()` for custom tools
- `init({ agentId, agentName, env })` matching Python `init(agent_id=...)`
- `observe({ asType: 'tool' })` alias of `type: 'tool'` (Python `as_type="tool"`)
- `govern()` inherits `agentId` from `init` / `TRACCIA_AGENT_ID`; pass `agentId` only to override
- README example: instrumented OpenAI + tool observe under `govern()`
- Redaction allowlist for `traccia.policy.*` span attributes (same pattern as `traccia.prompt.*`)
- HTTP client skip for `govern()` status and block calls, policy check and settle, and prompt-runtime fetches on axios and fetch, matching the Python SDK

### Fixed
- Policy settle now sends `trace_id` (Spend Cap per-run counters)
- Policy check HTTP errors return `check_http_error`, matching Python
- Integer OTel trace/span ids are padded hex, matching Python

## [0.1.13] - 2026-08-19

Includes the changes tagged as `v0.1.12`, which was not published to npm.

### Fixed
- The `loadPrompt` HTTP fetch is traced once, as a TOOL span, instead of twice
- `init()` auto-patches Gemini and Axios when patching is enabled
- Gemini usage totals are preserved when enrichers run before the span ends
- `evaluate()` falls back to a default agent name when none is set

## [0.1.11] - 2026-08-18

### Added
- Gemini (`@google/genai`) auto-instrumentation: `patchGemini()` / `wrapGeminiInteractionsCreate()` for `client.interactions.create` (Interactions API only, `@google/genai` `>=2.9.0`, tested against `2.17.1`)
- Usage read directly from provider `usage.total_*` fields (`total_input_tokens`, `total_output_tokens`, `total_thought_tokens`, `total_cached_tokens`, `total_tool_use_tokens`, `total_tokens`), never synthesized from input plus output, so thinking, cache, and tool-use tokens are not dropped. `total_tokens` falls back to input plus output only when the provider omits it
- `llm.previous_interaction_id` captured for multi-turn calls; `llm.model` falls back to the response's `model` when the request omits it
- Streaming (`stream: true`) calls create a span tagged `llm.streaming: true`. Usage and completion are not recorded, because `create()` resolves with a `Stream` before the model has produced output
- Soft-fails (no crash) when `@google/genai` is not installed

### Fixed
- `BatchSpanProcessor` no longer drops queued spans during `forceFlush()` or `shutdown()`. Overlapping flushes now wait for the in-flight export and fully drain the queue

## [0.1.10] - 2026-08-13

### Added
- `evaluate()` for offline experiments (platform dataset, local+persist, local-only)
- Eval-runtime client; local built-in scorers (`exact_match`, `contains`, `json_valid`); platform judge/code via server score
- Eval span attrs (`traccia.experiment.*`, `traccia.eval.source`, `traccia.dataset.*`) with redaction allowlist
- `result.summary()`, `result.url`, progress `N/M`, per-item error isolation, default persist and maxConcurrency 10

## [0.1.9] - 2026-08-09

### Fixed
- `LoadedPrompt.compile` stamps `traccia.prompt.id` on the active span, so Prompt Metrics joins on the id instead of the name alone

## [0.1.8] - 2026-07-16

### Added
- `loadPrompt` / `prefetchPrompts` with TTL cache (~60s), stale-while-revalidate, and explicit fallback
- `{{var}}` compile helpers (`LoadedPrompt.compile`) with shared golden fixtures
- Auto span attributes `traccia.prompt.*` on compile (name, version, version_id, label, is_fallback)
- `init({ promptCacheTtlS })` / `TRACCIA_PROMPT_CACHE_TTL_S` for cache TTL
- `init({ promptApiBase })` / `TRACCIA_PROMPT_API_BASE` when prompt-runtime host differs from the traces host (advanced deployments only)
- Redaction allowlist so `traccia.prompt.*` identity keys are not wiped by `"prompt"` substring matching

## [0.1.6] - 2026-07-13

First npm release with runtime policy enforcement and HIPAA support. Versions 0.1.5 and 0.1.7 were never published.

### Added
- `govern()`: observability plus runtime policy enforcement via the Traccia platform agent-status API
- `AgentBlockedError`, `checkAgentStatus()`, `disclosure()`, `enrichGovernanceAttributes()`
- Exported `governanceHooks` / `GovernanceManager` for lifecycle hook registration
- `runIdentity()` for run-scoped agent attribution (Python SDK parity)
- Default policy URLs derived from the tracing endpoint; advanced endpoint overrides via init or `[governance]` in `traccia.toml`
- HIPAA governance attributes (`hipaa.*`) and PHI soft warnings and redaction for healthcare workloads. Warnings never block spans. Traccia does not sign a BAA

### Changed
- `govern()` requires the Traccia platform; use `observe()` for tracing-only setups

### Fixed
- Redaction order: MRN, NPI, and DOB patterns run before phone and SSN, so NPI digits are not misclassified as phone numbers

## [0.1.4] - 2026-06-22

### Added
- `spanScope`, `runWithSpan`, `runWithSpanAsync` APIs for explicit span lifecycle control (Python SDK parity)
- `resolveServiceName()` helper with `OTEL_SERVICE_NAME` / `TRACCIA_SERVICE_NAME` / cwd fallback
- OTLP export now includes resource attributes: `service.name`, `tenant.id`, `agent.id`, `session.id`, `env`, `service_role`, `trace.debug`
- Cost processor: writes `llm.cost.usd`, `llm.pricing.*` metadata, staleness warnings at 7d (info) and 30d (warn)
- Cost resolver: prefix model matching via `lookupPrice` / `matchPricingModelKey`
- Token counter: `llm.usage.prompt_tokens` / `llm.usage.completion_tokens` / `llm.usage.total_tokens` attributes with `llm.usage.source`
- OpenAI instrumentation: `llm.completion`, `llm.openai.messages`, usage attribute aliases, response model backfill

### Changed
- OpenAI span renamed from `llm.openai.chat` to `llm.openai.chat.completions` for schema alignment with Python SDK
- Cost processor: skips cost annotation when `span.type` is present and not `"llm"` (case-insensitive)
- Governance enrichment: no longer uses `span.type` as `governance.event_type` (uses inference heuristic instead)
- Agent enricher: prefers `TRACCIA_AGENT_ID` / `TRACCIA_ENV` / `TRACCIA_AGENT_NAME` over legacy `AGENT_DASHBOARD_*` env vars
- OTLP exporter: includes `parentSpanContext` for correct trace hierarchy

### Fixed
- Removed debug `console.log` from tracer continuation logic

## [0.1.3] - 2026-06-16

### Fixed
- OpenAI Agents SDK integration loads the `@openai/agents` package instead of `agents`
- Dependency audit fixes

## [0.1.2] - 2026-06-15

### Fixed
- Metrics recording and export
- Security: patched dependency overrides for `protobufjs` (CVE-2026-41242), `esbuild`, and `minimatch`

## [0.1.1] - 2026-06-14

### Added
- `init()` as the primary entry point. `startTracing()` remains as an alias
- `Traccia` namespace object with `init`, `getTracer`, `observe`, `getCurrentSpan`, and the session, user, tenant, and project setters

## [0.1.0] - 2026-06-14

### Added
- First public release on npm, for Node.js 16 and later
- Tracer, spans, and context propagation with `AsyncLocalStorage`
- `observe()` decorator and wrapper
- Auto-instrumentation for OpenAI (chat completions and Responses), Anthropic, axios, and fetch
- Express and Fastify tracing middleware
- OpenAI Agents SDK and CrewAI integrations
- OTLP, HTTP, console, and file exporters, with batching, sampling, and rate limiting
- Token counting and local cost estimation, with a pricing config and JSON override
- Metrics recorder for token usage, cost, and duration
- Guardrail detection and governance enrichment processors
- PII redaction processor and helpers
- CLI: `check`, `config init`, `doctor`, and `pricing:status`, `pricing:refresh`, `pricing:clear`

# Models and providers

## Model ids

A model is selected as `<family>/<model>` with `--model` or `NULLRIVET_MODEL`; a resumed session
file supplies its last model when neither is given. The family is the text before the first `/`;
the rest is the model name sent to the provider. OpenRouter names have a vendor prefix of their
own:

```
anthropic/claude-sonnet-5-5
openai/gpt-5.4
google/gemini-3.5-flash
xai/grok-4.5
ollama/glm-5.3
openrouter/deepseek/deepseek-v4-flash
```

| Family | Provider | Credentials |
|---|---|---|
| `anthropic` | Anthropic Messages API | `ANTHROPIC_API_KEY` |
| `openai` | OpenAI Chat Completions and Responses APIs | `OPENAI_API_KEY` |
| `google` | Gemini API (Google AI Studio) | `GEMINI_API_KEY` |
| `xai` | xAI API (Grok) | `XAI_API_KEY` |
| `ollama` | Ollama, local or Ollama Cloud | `OLLAMA_API_KEY` for Ollama Cloud only |
| `openrouter` | OpenRouter | `OPENROUTER_API_KEY` |

## Resolution

nullrivet has no catalog file and never writes one. The capabilities of a model (context window,
output limit, reasoning and sampling support) are resolved in this order:

1. **Compiled catalog.** Curated entries built into nullrivet. When the id is in the catalog, the
   entry is used as is and nothing else is consulted.
2. **Discovery.** For ids missing from the catalog, nullrivet asks the provider about the model,
   with a 5 s timeout and an answer of at most 16 MiB, and keeps the answer in memory for the rest
   of the process:
   - Anthropic: `GET /v1/models/{model}` (with the API key);
   - OpenRouter: `GET /models`, the public listing (no key needed);
   - Ollama: `POST /api/show` on the server that serves the model;
   - OpenAI has no endpoint with this information, and Google and xAI models are not discovered,
     so only catalog models of these three families get exact values.
3. **Defaults.** When discovery is unavailable or fails, the model is accepted with a warning and
   conservative values: a 32,768-token window, 8,192 output tokens, no reasoning, and no sampling
   parameters.

A model the provider reports without tool calling is rejected, since the agent depends on it. A
model the provider says it does not have is an error rather than a fallback to defaults, so typos
fail early. Discovered output limits are capped at 32,768 tokens, like the catalog's, because a
larger limit only shrinks the room left for context.

`--context-window` and `--max-output` override the limits of the model chosen at start, whichever
source was used. A model switched to with `/model` is resolved without them.

A `NULLRIVET_<FAMILY>_BASE_URL` over plain `http` to a host other than the loopback, for a model
that needs an API key, is accepted with a warning: the key travels unencrypted. A compatible server
on the local network often answers only over `http`, so it is not refused.

### What the catalog stores

Only facts that belong to the API contract of a model id, which changes only when a provider
publishes a new id:

| Field | Meaning |
|---|---|
| `context_window` | Context window in tokens. |
| `output_max_tokens` | Output token limit. |
| `supports_sampling` | Whether `temperature` and `top_p` are accepted (absent means yes). |
| `supports_reasoning_effort` | Accepts a reasoning effort level. |
| `supports_reasoning` | Reasons behind an on/off switch, without levels. |
| `supports_adaptive_thinking`, `supports_effort_xhigh`, `supports_effort_max`, `max_thinking_budget` | Provider-specific reasoning details. |
| `reasoning_bound_to_history` | Replayed reasoning is rejected once anything sent before it has changed. |
| `cache_explicit_breakpoints` | Prompt caching needs explicit cache markers. |
| `extended_prompt_cache`, `extended_prompt_cache_24h_only` | Extended prompt-cache retention. |

`nullrivet --list-models` prints the catalog, one model per row, and exits. It needs no model,
prompt or network access:

| Column | Content |
|---|---|
| `MODEL` | The id to pass to `--model`. |
| `CONTEXT`, `OUTPUT` | Context window and output limit, in tokens. |
| `REASONING` | `levels` (reasons, and `--effort` sets the level), `yes` (reasons without levels; see [Reasoning effort](#reasoning-effort) for what `--effort` does) or `no`. |
| `ENDPOINT` | Where the model's requests go: the family's `NULLRIVET_<FAMILY>_BASE_URL` when set, otherwise the host the catalog names for the model (the Ollama Cloud models) or the family default. Credentials and query parameters in the URL are not shown. |

Prices are deliberately not stored. They change without the model id changing, especially on
OpenRouter, where routing, promotions and free tiers shift, so a compiled price table would always
be stale. nullrivet reports token counts instead (see [Usage and cost](#usage-and-cost)).

The OpenRouter catalog lives in `src/providers/openrouter/capabilities.ts`. Its context windows are
the window served by the default-routed provider, which can be smaller than the model's headline
maximum.

The Google and xAI catalogs (`src/providers/google/capabilities.ts`,
`src/providers/xai/capabilities.ts`) list current models whose ids were checked against each API's
model listing:

| Family | Models |
|---|---|
| `google` | `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-pro-preview`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemini-2.5-flash-lite` |
| `xai` | `grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-build-0.1`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning` |

### Discovery mapping

**Anthropic**

| Model field | Capability |
|---|---|
| `max_input_tokens` | `context_window` |
| `max_tokens` | `output_max_tokens` |
| `capabilities.thinking.types.adaptive` | `supports_adaptive_thinking`, and `reasoning_bound_to_history`, which the listing does not report |
| `capabilities.thinking.types.enabled` (without adaptive) | `supports_reasoning` (manual budget) |
| `capabilities.effort`, `capabilities.effort.xhigh` | `supports_reasoning_effort`, `supports_effort_xhigh` |
| — | `supports_sampling: false`, because several thinking models cannot turn thinking off |

**Ollama**

| `/api/show` field | Capability |
|---|---|
| `model_info.<arch>.context_length` | `context_window` |
| `thinking` in `capabilities` | `supports_reasoning` |
| `tools` missing from `capabilities` | model rejected (servers that do not report capabilities are trusted) |

**OpenRouter**

| Listing field | Capability |
|---|---|
| smaller of `context_length` and `top_provider.context_length` | `context_window` |
| `top_provider.max_completion_tokens` (8,192 when absent), capped at the window | `output_max_tokens` |
| `reasoning` in `supported_parameters` | `supports_reasoning` |
| `temperature` missing from `supported_parameters` | `supports_sampling: false` |
| `tools` missing from `supported_parameters` | model rejected |

Effort levels are never inferred from the listing, because a level the model does not accept is
rejected by the API.

## Output limit per request

The output limit of a request starts at the smaller of the model's `output_max_tokens` and a
quarter of its context window, and shrinks as the conversation grows so that prompt and answer
always fit in the window. See [ARCHITECTURE.md](ARCHITECTURE.md#context-management).

## Reasoning effort

`--effort` (`low`, `medium`, `high`, `xhigh`, `max`) is translated per model:

- models with `supports_reasoning_effort` receive the level in the provider's own parameter
  (Anthropic `output_config.effort`, OpenAI and OpenRouter `reasoning.effort`, xAI
  `reasoning_effort`, Gemini 3 and later `thinkingConfig.thinkingLevel`); OpenAI models get the
  highest level they accept when `--effort` names a higher one (`max` on the gpt-6 models, `xhigh`
  on the other gpt-5 models, `high` on gpt-5-nano), OpenRouter gets `xhigh` for `max`, Anthropic
  models without `xhigh` get `high`, and on xAI and Gemini `xhigh` and `max` become `xhigh` where
  the model accepts it and `high` elsewhere;
- Gemini 2.5 models take a thinking token budget instead, sized from the level and capped by the
  model's `max_thinking_budget`;
- models with only `supports_reasoning` have reasoning switched on (Anthropic models with a manual
  budget get one sized from the level; Ollama `gpt-oss` gets low/medium/high);
- other models ignore it.

Without `--effort`, no effort is sent and the provider's default applies. Anthropic models with
adaptive thinking think by default.

## Anthropic

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | API key. Required. |
| `NULLRIVET_ANTHROPIC_BASE_URL` | Endpoint (default `https://api.anthropic.com`). |
| `NULLRIVET_ANTHROPIC_CACHE_TTL` | `1h` selects the one-hour prompt cache; anything else keeps the default five minutes. |
| `NULLRIVET_ANTHROPIC_THINKING` | `0` stops requesting adaptive thinking (default on). The Claude 5 models think without the request, so it does not turn their thinking off. |
| `NULLRIVET_ANTHROPIC_REASONING_REPLAY` | Send signed thinking back on tool follow-ups (default on, adaptive models only). With `0`, the Claude 5 models still think on requests with tools; their thinking is only not sent back. |

- **Prompt caching** places cache breakpoints after the system prompt, after the tool definitions
  and on the latest message, so each request reuses the prefix of the previous one.
- **Thinking** blocks are replayed unmodified on tool follow-ups, which the API requires when
  thinking precedes a tool call. They are dropped from the part of the conversation that is
  compacted.
- **Thinking bound to the history.** On Fable 5.2, and on Opus 5.5, Sonnet 5.5 and Haiku 5.5 for
  accounts created from 2026-08-31, a thinking block is accepted only while the system prompt,
  the tools and every message before it are unchanged; a block sent back after a change is
  rejected with HTTP 400, and so is every later one. For these models, and for adaptive models
  outside the catalog, nullrivet removes every thinking block from the conversation before the
  first request after a compaction, a mode switch, reloaded `AGENTS.md` instructions, a change of
  date, or the resumption of a session. The model continues without the reasoning of the earlier
  turns; removing all of the blocks is accepted, where removing only some is not. If the API
  still rejects the thinking sent back, after a change nullrivet does not detect, every block is
  removed, a warning is shown and the request is sent once more.
- `ANTHROPIC_AUTH_TOKEN` is never read: only the API key above is sent.

## OpenAI

| Variable | Description |
|---|---|
| `OPENAI_API_KEY` | API key. Required. |
| `NULLRIVET_OPENAI_BASE_URL` | Endpoint (default `https://api.openai.com/v1`); also works with compatible servers. |
| `NULLRIVET_OPENAI_PROMPT_CACHE_RETENTION` | `in_memory` opts out of the 24-hour prompt cache on models that allow it. |
| `NULLRIVET_OPENAI_REASONING_REPLAY` | Send encrypted reasoning items back on tool follow-ups (default on). |
| `NULLRIVET_OPENAI_INCLUDE_USAGE` | `0` stops requesting usage in streams, for compatible servers that reject it. |

- Models that accept a reasoning effort use the Responses API (with `store: false`, so nothing is
  kept on OpenAI's side); the others use Chat Completions.
- A Responses answer left incomplete ends as cut by the output limit (`max_output_tokens`), as a
  refusal (`content_filter`), or, for any other reason, with an `openai.incomplete` error: an
  answer cut short does not pass for a complete one.
- A prompt cache key derived from the system prompt and the tools keeps requests on warm caches.
- `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` are never read or sent.

## Ollama

| Variable | Description |
|---|---|
| `OLLAMA_API_KEY` | Key for Ollama Cloud (`https://ollama.com`). Not needed for a local server. |
| `NULLRIVET_OLLAMA_BASE_URL` | Server for every Ollama model, overriding the defaults below. |
| `NULLRIVET_OLLAMA_NUM_CTX` | Context window to request from a local server (default 32,768). |
| `NULLRIVET_OLLAMA_KEEP_ALIVE` | How long the server keeps the model loaded. |
| `NULLRIVET_OLLAMA_REASONING_REPLAY` | Send the model's thinking back on tool follow-ups (default on). |

- Catalog models marked as cloud models are served from `https://ollama.com`; every other model
  from `http://localhost:11434`. The key is only ever sent to `https://ollama.com`.
- A local server is asked for at most 32,768 tokens of context unless `NULLRIVET_OLLAMA_NUM_CTX` is
  set, to protect the memory of the machine; the reported window is reduced to match.
- Some Ollama versions truncate a prompt that exceeds the window instead of rejecting it, so the
  compaction trigger is the main protection there.

## OpenRouter

| Variable | Description |
|---|---|
| `OPENROUTER_API_KEY` | API key. Required. |
| `NULLRIVET_OPENROUTER_BASE_URL` | Endpoint (default `https://openrouter.ai/api/v1`). Must be http or https. |
| `NULLRIVET_OPENROUTER_TITLE` | App title sent in `X-Title` (default `nullrivet`). |
| `NULLRIVET_OPENROUTER_REFERER` | Sent in `HTTP-Referer` only when set. |
| `NULLRIVET_OPENROUTER_REASONING_REPLAY` | Send the model's reasoning back on tool follow-ups (default on, for reasoning models). |

Request behavior:

- **No automatic truncation.** OpenRouter's middle-out compression is disabled, so the prompt is
  never cut silently; nullrivet sizes requests against the window instead.
- **No account data leaks.** The OpenAI SDK used for the transport would otherwise read
  `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` from the environment and send them to OpenRouter; both
  are disabled. Only the API key and the attribution headers above are sent.
- **Retries** are done by nullrivet, not by the SDK, so attempts are never multiplied. See
  [ARCHITECTURE.md](ARCHITECTURE.md#provider-step-and-retries).
- **Abort** cancels the HTTP request itself.
- **Prompt caching on models with explicit markers** (`cache_explicit_breakpoints`, the Qwen
  models, which Alibaba serves and caches only behind a marker): markers go on the system prompt,
  on the project's instructions and on the latest message, a tool result included, so each step
  reads the steps before it from the cache, at most 4 in a request. The markers of the messages
  give way to those of the system prompt; a system prompt that alone asks for more than 4 is
  refused before the request is sent. Other models are sent no markers. Alibaba's `prompt_cache_breakpoint` field is not used: OpenRouter accepts it and caches
  nothing.

### Free models

OpenRouter's `:free` routes are selected and used like any other model. Differences to keep in
mind:

- OpenRouter can withdraw a free route at any time; a route that existed yesterday may answer 404
  today, which is why the catalog keeps only free models verified to work with tools;
- free routes have stricter rate limits: nullrivet retries a 429 response up to 3 attempts in all,
  honoring `Retry-After` up to 8 s, so a longer limit can still fail the request
  ([retries](ARCHITECTURE.md#provider-step-and-retries));
- some free endpoints may record prompts on the provider side; each model's page on OpenRouter
  states its data policy.

To list the free models that currently support tools:

```bash
curl -s https://openrouter.ai/api/v1/models \
  | jq -r '.data[] | select((.id | endswith(":free")) and (.supported_parameters | index("tools"))) | .id'
```

## Google

| Variable | Description |
|---|---|
| `GEMINI_API_KEY` | API key from Google AI Studio. Required. |
| `NULLRIVET_GOOGLE_BASE_URL` | Endpoint including the API version (default `https://generativelanguage.googleapis.com/v1beta`). |

- Requests go to `streamGenerateContent` over plain HTTP, with no SDK, so no other credential or
  setting is read from the environment. The key is sent in the `x-goog-api-key` header, never in
  the URL.
- **Thought signatures.** Thinking models attach a signature to their function calls, and
  Gemini 3 and later reject a function call of the current turn whose signature is not sent back.
  nullrivet keeps each signature unmodified, attached to the part it came with, and sends it back
  on every following request. Function calls made by another model, after a switch with
  `/model`, have no signature; the first of them in a step is sent with the placeholder Google
  documents for history from another model.
- Tool schemas are sent as JSON Schema (`parametersJsonSchema`), so keywords such as
  `additionalProperties` are accepted.
- Gemini 3 and later models are sent no `temperature` or `top_p`, as Google advises keeping their
  defaults on these models.
- Usage counts thinking tokens as output tokens; Gemini reports them separately.
- `gemini-2.5-flash-lite` is served only to projects that used Gemini 2.5 before; other projects
  get a 404 naming the model to use instead.

## xAI

| Variable | Description |
|---|---|
| `XAI_API_KEY` | API key. Required. |
| `NULLRIVET_XAI_BASE_URL` | Endpoint (default `https://api.x.ai/v1`). |

- The xAI API speaks OpenAI Chat Completions; the OpenAI SDK is used as the transport, with
  `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID` disabled so they are never sent to xAI.
- Reasoning models reject `stop`, so stop sequences are sent only to non-reasoning models.
- Requests to `https://api.x.ai/v1` carry an `x-grok-conv-id` header, a hash of the system prompt
  and the tools, which routes a session to the same server and raises prompt-cache hits.
- Usage counts reasoning tokens as output tokens; xAI reports them apart from the completion
  tokens.
- Grok's reasoning is not sent back: Chat Completions has no input for it.

## Usage and cost

Each model request reports its token usage in a `usage` event: input, output, cache read and cache
write tokens, as the provider reports them. nullrivet does not compute cost. A count that is not a
positive number (negative, or of another type) counts as zero, and a fraction rounds up: a negative
count would lower the session's total and let requests through `--max-tokens`.

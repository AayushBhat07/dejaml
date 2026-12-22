# Sub-phase 6.11 — Google Gemini as a model provider

**Status:** `IN PROGRESS` (works end to end on 19 Dec 2026: 79.88 like Sonnet at $0.82; its plans follow the paper more literally than Sonnet's, so the 3-run comparison is still to do)
**Completed:** `—`
**Commit:** `fill after the first real Gemini run`
**Owner:** `aayush`

## Objective

Let the product run its agents on Google's Gemini models, starting with Gemini 4 Hydrogen, next to the
existing providers. Claude Sonnet stays the default. This is a product option, not a study arm.

## Model facts (checked 19 Dec 2026)

| | Gemini 4 Hydrogen |
| --- | --- |
| Model id | `gemini-4-hydrogen` |
| Released | 12 Nov 2026 (Gemini API, AI Studio) |
| Price | $1.50 per million input tokens, $7.50 per million output tokens, flat over the whole context; no cached-input price published |
| Context | 1M input tokens |
| Tool calling | Yes (`tools`, `tool_choice`) |

Sources: Google's launch post
(https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/),
the OpenAI compatibility page (https://ai.google.dev/api/compatibility) and the thought signatures page
(https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures). Thinking tokens and the
`completion_tokens` gap are reported on Google's developer forum.

## Why the custom provider was not enough

Google's OpenAI-compatible endpoint (`https://generativelanguage.googleapis.com/v1beta/openai`) would
accept the existing `custom` provider for one turn, then fail every agent on its second turn:

1. **Thought signatures.** Gemini 3 and 4 return a signature on the first tool call of each step, at
   `tool_calls[i].extra_content.google.thought_signature`, and answer HTTP 400 if the next request does not
   send it back in the same place. The adapter dropped unknown tool-call fields.
2. **Thinking tokens.** `completion_tokens` leaves out thinking tokens, but `total_tokens` counts them and
   Google bills them as output. Cost would have been under-reported.
3. **Output cap.** Google documents `max_tokens`; the adapter sent `max_completion_tokens`.

## Delivered

- **`google` provider** (`packages/agent-runtime/src/providers/registry.ts`). Enabled by
  `DEJAML_GOOGLE_API_KEY`; models from `DEJAML_GOOGLE_MODELS` (default `gemini-4-hydrogen`). The endpoint is
  fixed in code, like Cheaper Inference: `DEJAML_GOOGLE_BASE_URL`, `_URL` and `_ENDPOINT` are configuration
  errors. Its route is `official` (Google's own API), and `/api/health` reports
  `generativelanguage.googleapis.com`. It is listed after Anthropic and Cheaper Inference, so the browser
  and the study scripts still pick Claude first.
- **Thought signatures kept** (`openai.ts`, `types.ts`). A tool call's `extra_content` is stored as
  `ToolCall.extraContent` (also from streamed deltas) and sent back unchanged on later turns. Providers that
  never send it see no change.
- **Thinking tokens counted.** Output tokens are `max(completion_tokens, total_tokens - prompt_tokens)`. For
  OpenAI and Cheaper Inference the two are equal, so nothing changes there.
- **`max_tokens`** for the Google provider only (`maxTokensField` option on the OpenAI-compatible adapter).
- **Thinking headroom.** Gemini counts hidden thinking inside `max_tokens`, so the Google adapter adds
  `DEJAML_GOOGLE_THINKING_TOKENS` (default 24,576, 0 to 65,536) to each call's cap. The runtime's per-turn cap
  (8,000) still applies to the visible reply. `DEJAML_GOOGLE_REASONING_EFFORT` (minimal, low, medium, high) is
  sent as `reasoning_effort` when set. When a turn ends at the output limit without a tool call, the runtime now
  tells the agent that, instead of saying the server dropped a tool call.
- **Acceptance route.** `accept-real-paper.mjs` accepts `google` as a direct vendor API, only on
  `https://generativelanguage.googleapis.com`.
- `DEJAML_GOOGLE_API_KEY` is read from the secret provider (`boundaries.ts`), counts as a configured provider
  in `start-local.mjs`, and is in the key-leak pattern of `accept-real-paper.mjs`. `.env.example` documents
  it.

## Files changed

- `packages/agent-runtime/src/providers/registry.ts`, `openai.ts`, `types.ts`
- `packages/agent-runtime/src/providers/google.test.ts` (new), `registry.test.ts`
- `apps/api/scripts/acceptance-route.mjs`, `acceptance-route.test.mjs`, `accept-real-paper.mjs`
- `apps/api/src/boundaries.ts`, `scripts/start-local.mjs`, `.env.example`
- `acceptance/blinding/gemini-urban-matrix.json` (new)

## Decisions and deviations

- A first-class provider instead of documenting the custom one: the custom provider cannot keep thought
  signatures without the adapter change, and a fixed endpoint keeps the key from being sent anywhere else.
- No built-in price. `DEFAULT_PRICES` stays empty on purpose; set
  `DEJAML_MODEL_PRICES={"gemini-4-hydrogen":{"inputPerMTok":1.5,"outputPerMTok":7.5}}` to get cost in reports.
- Record and replay (6.9) stores tool calls without `extraContent`. A replay sent to Gemini itself would
  fail on the second turn; replays are meant for local deterministic models, so this is left as is.
- Sampling (`temperature`, `seed`) is not sent to Google; its defaults apply.

## Real-model test plan (not run yet)

Three runs on Urban Land Cover, blind (the default) in the open lab, the same paper, arm and seed as the
two Sonnet blind/open rows in `acceptance/blinding/results/01-smoke-open-lab`.

On the Mac, in `.env.local` (keep a backup):

```
DEJAML_GOOGLE_API_KEY=<key from AI Studio>
DEJAML_GOOGLE_MODELS=gemini-4-hydrogen
DEJAML_MODEL_PRICES={"gemini-4-hydrogen":{"inputPerMTok":1.5,"outputPerMTok":7.5}}
DEJAML_RESEARCH_CONDITIONS=1
```

Then start the API and run:

```
DEJAML_ACCEPT_PROVIDER=google DEJAML_ACCEPT_MODEL=gemini-4-hydrogen \
  node apps/api/scripts/blinding-study.mjs acceptance/blinding/gemini-urban-matrix.json \
  ~/Desktop/ClaudeWork/DejaML-gemini-urban-<date>
```

Compare with the Sonnet rows:

| Measure | Sonnet 5.5 (2 runs) | Gemini 4 Hydrogen (3 runs) |
| --- | --- | --- |
| Plan approved first try | 2 of 2 | |
| Re-plans | 0, 0 | |
| Measured value (paper 81.66) | 79.88, 79.88 | |
| Status | not_reproduced, not_reproduced | |
| Files changed | none | |
| Tokens in / out | 260k / 10.6k, 293k / 12.9k | |
| Cost | ~$0.94 and ~$1.07 at Sonnet's $3 / $15 list price | |

Expected cost: with Sonnet-like token counts a run is about $0.50; thinking tokens and different
tokenization could make it $0.50 to $1.50. Three runs should cost $2 to $4; stop at $5.

Pass bar for offering Gemini as a real alternative: at least 2 of 3 runs reach a measured value with the
plan approved, the measured value is 79.88 like Sonnet's, and no harness failure is caused by the provider
(HTTP 400s about thought signatures, empty turns, malformed tool calls).

## Real runs (19 Dec 2026, Mac, test branch main + PR #35 + this PR)

| Run | Result |
| --- | --- |
| `run_37c0f794` (2:45 pm IST) | Every call HTTP 503 "high demand"; inconclusive, $0. |
| `run_ee4012c4` (~5 pm IST) | 503s, then HTTP 429 `generate_content_free_tier_requests` limit 20: the key was on the free tier. $0. |
| `run_979c3d2e` (~10:30 pm IST, billing on) | Plan approved first try, 0 re-plans, no 503/429, no thought-signature errors. Engineer and the fresh-lab replay both measured **79.88** (paper 81.66, tolerance 1), 0 files changed, 1 official run (exit 0). 159,993 input + 305,449 cached input, 43,087 output tokens, 37 model calls, 4 min 47 s, **$1.02** (cached tokens unpriced). Status inconclusive: the Independent Reviewer made 3 tool calls, then 3 turns each used the whole 8,000-token cap with no tool call, so engineer-1 was not reviewed. |

| `run_e394ad8c` (~10:40 pm IST, with the thinking headroom) | Every agent finished, no output-limit warnings, no Google errors. Plan approved first try, 0 re-plans, 0 files changed, 79.88 (replay 79.88). 162,148 input + 241,839 cached input, 27,914 output tokens, 35 model calls, 4 min 1 s, **$0.82**. Status inconclusive for a real reason: the blind Reviewer judged the run not equivalent to the approved plan, because Gemini's plan (written from the paper) asked for a stratified validation split and train-statistics scaling of test features, while the authors' notebook uses an unstratified split (random_state 42) and scales the test set with its own statistics. The Supervisor agreed. |

Sonnet's two blind/open Urban runs: plan approved first try, 79.88, not_reproduced, about $0.94 and $1.07 at list
price. So Gemini matched Sonnet's measurement at about the same cost, and the one failure was the thinking
budget, fixed above. After the fix Gemini ran end to end; its plan followed the paper's text more literally than
Sonnet's (which matched the notebook), so the blind Reviewer flagged real differences between plan and code and the
status was inconclusive rather than not_reproduced. That is a planning difference, not a provider bug. Repeat runs (#12) only run in the locked lab, so this open-lab matrix does not exercise them.

## Next

`6.11 — first real Gemini runs` once the key and spend are approved.

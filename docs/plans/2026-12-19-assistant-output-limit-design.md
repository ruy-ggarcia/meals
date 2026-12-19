# Assistant output limit design

This design fixes issue #60: the assistant can't answer large planning
requests because they reach the output limit.

## Intent

A family asks the assistant for large planning requests, such as the menus of
more than one week with a PDF and an image attached. Claude Haiku 5.5 thinks
by default, and its thinking and its answer share the 16,000 tokens of
`max_tokens`, so the answer stops before it's complete. The window then shows
"The assistant couldn't answer." with **Retry**, and every retry fails the
same way.

The assistant must answer such a request within a wait that the family
accepts: up to about five minutes, with "Thinking…" in the window. When a
request is still too big for one turn, the window must say so and tell the
family how to make it smaller.

## Goals

- The request of the issue, the menus of more than one week with a PDF and
  an image attached, gets an answer from Claude Haiku 5.5 within the time
  limit of a turn.
- A turn that fails because its request is too big shows a text that asks the
  family to break the request into simpler ones or to ask in several steps,
  with **New conversation**.
- A conversation whose last turn failed because its request or the
  conversation is too big takes no more messages, since the model would read
  the failed message again.
- The `assistant turn` log line counts the tokens of every call that returned
  an answer, including a call whose answer reached the output limit.
- Automated tests cover the new limits and the new failure, and fail without
  the fix.

## Non-goals

- Streaming.
- Prompt caching and replaying thinking blocks, which issue #51 covers.
- Showing progress during a turn: the window keeps "Thinking…".
- Choosing the effort for each request.
- Changing the effort or the output limit of the OpenAI adapter.

## Anti-goals

- A **Retry** that can only fail the same way.
- A request that the chosen model rejects. Settings lets the family choose
  any model that the key lists, and some reject `effort` or have a lower
  maximum output, such as Claude Haiku 4.5.

## Constraints

- Without streaming, the built-in `fetch` of Node.js fails a request whose
  response headers take more than 300 seconds, with the cause code
  `UND_ERR_HEADERS_TIMEOUT`. On Node.js 22.22.1, a request to a local server
  that answered after 310 seconds failed after 302 seconds. A response
  without streaming sends its headers only when the answer is complete, so
  every call must end well before 300 seconds.
- The adapters call the APIs with `fetch` and no SDK. The server has one
  runtime dependency, Express.
- Claude Haiku 5.5 wrote 234 to 254 output tokens per second in the attempts
  that the issue logs.

## Approaches

1. **Limits under the ceiling of Node.js, without streaming.** Chosen. The
   output limit becomes the model's maximum, the effort becomes explicit, and
   the time limits rise as far as the ceiling allows. It's the smallest
   change, and a wait of about five minutes fits under the ceiling.
2. **Streaming in both adapters.** Removes the ceiling and could show the
   answer as it arrives, but needs a hand-written parser of server-sent
   events for two APIs. It's a much larger change, and the wait that the
   family accepts doesn't need it.
3. **Less work at the current limits.** A lower effort and smaller proposals,
   with the limits unchanged. It guarantees nothing: a planning request that
   succeeded on 2026-12-07 already took 177.9 of its 180 seconds.

## Design

### Output limit and effort

- Before its first call, the Anthropic adapter reads its model with
  `GET /v1/models/{model_id}` and keeps the answer for the life of the
  provider. The read has the time limit of a model list, `LIST_TIMEOUT_MS`.
  A read that fails fails the call, and isn't kept, so the next call reads
  the model again. A read that runs out of time fails with the kind
  `network` or `other`, never `timeout`, because a slow read of the model
  says nothing about the size of the request.
- `max_tokens` is the model's `max_tokens`, which is 128,000 for Claude
  Haiku 5.5. The Messages API requires `max_tokens`, so a model whose details
  give no output limit can't be used: the model list of Settings leaves it
  out, and a call with it, such as one that the environment variables set
  up, fails with the kind `other`. With the time limits below, the time limit of a call ends a long
  answer before the output limit does.
- The request sends `output_config: { effort: EFFORT }` only when the model's
  `capabilities` say that it supports that level of effort. It leaves
  `thinking` out, so each model uses its default, which is adaptive thinking
  on Claude Haiku 5.5.
- `EFFORT` is a constant, `low` or `medium`, chosen by the measurement below.

### Measurement of the effort

Before the merge, run the request of the issue against Claude Haiku 5.5 a few
times at `low` and a few times at `medium`, with the real attachments and the
owner's API key, which costs a few cents. For each run, record whether it
answered within the turn, its duration, and its output tokens, and have the
owner judge whether the proposed menus follow the family preferences and the
attachments. Choose `low` when it answers as well as `medium`, and `medium`
otherwise. Record the result in the comment of `EFFORT`. This is a manual
check, not an automated test.

### Time limits

| Limit | Before | After |
|-------|--------|-------|
| Each call, both adapters | 120 s | 270 s |
| Each turn | 180 s | 300 s |

A turn has room for one call of the full 270 seconds and the shorter calls
around it.

### Instructions

The planning guide asks the model to propose the menus of one week per
`propose_menus` call, instead of every slot of a request in one call. Each
answer then holds the proposals of one week at most.

### Failure of a request that's too big

- A new kind of `ProviderError`, `output_limit`, means that an answer reached
  the output limit: `stop_reason` `max_tokens` in the Anthropic adapter, and
  `status` `incomplete` with the reason `max_output_tokens` in the OpenAI
  adapter.
- `http.js` classifies the cause `UND_ERR_HEADERS_TIMEOUT` as `timeout`
  instead of `network`.
- The outcome `limit`, which covers a turn that ran for 30 tool rounds or for
  its time limit, also covers the kinds `output_limit` and `timeout`. With
  calls of 270 seconds, a call that runs out of time almost always carries a
  request that's too big.
- The failed message stays in the conversation, and the model would read it
  together with any next message. A smaller request in the same conversation
  therefore can't help, so a conversation whose last turn failed with
  `limit` or `too_long` takes no more messages:
  - The server rejects a message and a retry in it with a `ConflictError`
    that says to start a new conversation.
  - The window shows the failure with **New conversation** only, and
    disables **Send**. The message field and **Attach files** stay usable,
    as they are while the assistant answers, so the family can write the
    smaller request. **New conversation** keeps the text and the attached
    files, as it does today, so the family sends them in the new
    conversation.
  - **Apply** and **Discard** stay available, so the family can save or drop
    the pending changes of earlier turns before it starts a new
    conversation.
- The text of `limit` in the window becomes: "This request is too big for one
  answer. Start a new conversation, and break the request into simpler ones
  or ask in several steps."
- The server logs `assistant turn failed` with the cause for the outcome
  `limit` too, so the log tells an output limit, a call that ran out of time,
  a turn that ran out of time, and the round limit apart.

### Log of the tokens

When an adapter rejects an answer that the provider returned, such as an
answer that reached the output limit, the `ProviderError` carries the usage
of that answer. The counting provider in `conversations.js` adds it to the
turn's usage. A call that ran out of time has no answer and so no usage.

### Documentation

`README.md` describes `limit` as 30 tool rounds or 3 minutes, and the
message and retry routes of the API, and `docs/deployment.md` describes what
`assistant turn failed` logs. Both change with the design.

## Left to the builder

- The final wording of the window text and of the planning guide.
- Whether the read of the model lives in the Anthropic adapter or in a helper
  that it shares with `listAnthropicModels`.
- The exact shape of the model's `capabilities` for effort, checked against
  the documentation of the Models API.
- Where each test goes, following `docs/testing.md`, and whether the window
  change needs a Playwright test in `e2e/`.

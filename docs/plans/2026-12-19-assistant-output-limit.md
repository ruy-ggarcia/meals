# Assistant output limit implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** The assistant answers large planning requests within a turn of
5 minutes, and a request or a conversation that's too big ends the
conversation with a text that says how to ask for less.

**Architecture:** The Anthropic adapter reads its model from the Models API
to send the model's maximum output and an explicit effort. Both adapters get
a call limit of 270 seconds, under the 300-second ceiling of the `fetch` of
Node.js, and conversations get a turn limit of 300 seconds. A new
`ProviderError` kind, `output_limit`, joins the outcome `limit`, and a
conversation whose last turn failed with `limit` or `too_long` takes no more
messages on the server and in the window.

**Tech stack:** Node.js 22, Express 5, `node:test`, happy-dom, Playwright,
Biome, TypeScript checks through JSDoc.

**Spec:** `docs/plans/2026-12-19-assistant-output-limit-design.md`

## Global constraints

- No streaming, and no new runtime dependency.
- Call limit of each adapter: `270000` ms. Turn limit: `300000` ms. Read of
  the model: `LIST_TIMEOUT_MS` (4000 ms).
- `max_tokens` is the model's `max_tokens` from `GET /v1/models/{model_id}`.
- `output_config: { effort: EFFORT }` only when the model's `capabilities`
  support that level. `thinking` stays out of the request.
- Window text of `limit`, verbatim: "This request is too big for one answer.
  Start a new conversation, and break the request into simpler ones or ask
  in several steps."
- Every artifact is in US English and follows `AGENTS.md`: Conventional
  Commits, the glossary, the Google style for docs, and A to Z order where
  nothing else decides.
- Every test follows `docs/testing.md`: one guarantee, the naming rules, no
  flaky test.
- Before each commit, `npm run lint`, `npm test`, and `npm run typecheck`
  pass. A task that changes `public/` also runs the e2e tests of the
  assistant: `npm run test:e2e -- e2e/assistant.spec.js
  e2e/assistant.mobile.spec.js`.
- Commits carry no attribution trailer.

## Review focus

1. A model without `capabilities.effort`, or whose `effort` lacks the level
   of `EFFORT`, such as Claude Haiku 4.5: the request leaves out
   `output_config` instead of failing with a 400. Pinned in Task 2.
2. A read of the model that runs out of time: the turn fails with
   `provider` and **Retry**, never with the text of a request that's too
   big. Pinned in Task 2.
3. Two tabs on one conversation: the second tab sends after the first one
   showed the failure. The server rejects it with `409`, and the window
   shows the server's text. Pinned in Task 4.
4. A conversation that failed with `limit` still has pending changes from
   earlier turns: **Apply** and **Discard** work. Pinned in Task 4.
5. A failure with `provider` in a conversation: the next message still
   merges with the failed one and runs, as it does today. Pinned in Task 4.

---

### Task 1: Classify the output limit and the header timeout

**Files:**

- Modify: `server/assistant/providers/errors.js`
- Modify: `server/assistant/providers/http.js`
- Test: `test/provider-anthropic.test.js`

**Interfaces:**

- Produces: `ProviderErrorKind` gains `"output_limit"`.
- Produces: `new ProviderError(kind, message, { usage })`, where the third
  argument is optional and `usage` is
  `{ inputTokens: number, outputTokens: number }`. The error exposes
  `error.usage`, or `undefined`.
- Produces: `getJson({ fetch, url, headers, timeoutMs, apiKey, signal })`,
  where `signal` is optional and aborts as in `postJson`.

- [ ] **Step 1: Write the failing test**

In the `describe("server/assistant/providers/anthropic.js")` block, next to
"names only the error code in a network error":

```js
test("rejects with timeout when the headers take too long", async () => {
  const fetch = async () => {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("Headers Timeout Error"), {
        code: "UND_ERR_HEADERS_TIMEOUT",
      }),
    });
  };
  const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, fetch });
  await rejectsWithKind(
    provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
    "timeout",
  );
});
```

Once Task 2 adds the read of the model, this stub fetch must answer that read
with the model, or the read's error would mask the call's. Task 2 changes it.

- [ ] **Step 2: Run the test to verify that it fails**

Run: `node --test --test-name-pattern="headers take too long" test/provider-anthropic.test.js`
Expected: FAIL, with the kind `network` instead of `timeout`.

- [ ] **Step 3: Implement**

In `requestJson` of `http.js`, a failure whose `errorCode` is
`UND_ERR_HEADERS_TIMEOUT` throws `ProviderError("timeout", "No answer
headers within 300000 ms")`. Add the `usage` option to `ProviderError`, the
`output_limit` kind to its typedef, and `signal` to `getJson`.

- [ ] **Step 4: Run the tests to verify that they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/assistant/providers/errors.js server/assistant/providers/http.js test/provider-anthropic.test.js
git commit -m "fix(assistant): count a header timeout as a timeout"
```

### Task 2: Send the model's output limit and an explicit effort

**Files:**

- Modify: `server/assistant/providers/anthropic.js`
- Test: `test/provider-anthropic.test.js`

**Interfaces:**

- Consumes: `ProviderError(kind, message, { usage })` and `getJson` with
  `signal`, from Task 1.
- Produces: `createAnthropicProvider` with a default `timeoutMs` of
  `270000`. An answer with `stop_reason` `max_tokens` rejects with
  `ProviderError("output_limit", "The answer reached the output limit",
  { usage })`.
- Produces: the exported constant `EFFORT = "medium"`. Task 7 may change its
  value.

The model read: before the first `complete`, the adapter gets
`${baseUrl}/v1/models/${encodeURIComponent(model)}` with the key, the API
version, `LIST_TIMEOUT_MS`, and the call's signal, and keeps the promise of
its result. A rejected read clears what it kept. A `max_tokens` that isn't a
positive integer rejects with `ProviderError("other", "The model has no
output limit")`. A read that rejects with `timeout` rethrows as
`ProviderError("other", "The model's details took longer than 4000 ms")`.
Check the shape of `capabilities.effort` against
<https://platform.claude.com/docs/en/api/models/retrieve> and note the date
in the file's header comment. The expected shape is
`{ supported: boolean, low: { supported }, medium: { supported }, ... }`.

`useStub` in the test file answers `GET /v1/models/claude-test` with
`MODEL_INFO`, and every other request as it does today:

```js
const MODEL_INFO = {
  type: "model",
  id: MODEL,
  display_name: "Claude Test",
  created_at: "2026-11-01T00:00:00Z",
  max_input_tokens: 1000000,
  max_tokens: 128000,
  capabilities: {
    effort: { supported: true, low: { supported: true }, medium: { supported: true } },
  },
};
```

The stub fetch of "rejects with timeout when the headers take too long", from
Task 1, answers `GET /v1/models/claude-test` with `MODEL_INFO` as a JSON
`Response`, and throws its error only for `/v1/messages`. The other tests
with their own `fetch`, such as "rejects with network when the connection is
refused", keep their assertions: the read fails with the same kind of error
as the call would.

- [ ] **Step 1: Write the failing tests**

```js
test("sends the output limit of the model as max_tokens", async (t) => {
  const { provider, requests } = await useStub(t);
  await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
  assert.equal(requests.at(-1).body.max_tokens, 128000);
});

test("sends the effort when the model supports it", async (t) => {
  const { provider, requests } = await useStub(t);
  await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
  assert.deepEqual(requests.at(-1).body.output_config, { effort: EFFORT });
  assert.equal("thinking" in requests.at(-1).body, false);
});

test("leaves out the effort when the model doesn't support it", async (t) => {
  // MODEL_INFO with capabilities.effort = { supported: false }
  // assert.equal("output_config" in requests.at(-1).body, false);
});

test("leaves out the effort when the model lacks its level", async (t) => {
  // MODEL_INFO whose effort supports only "high"
});

test("reads the model once for every call", async (t) => {
  // two complete() calls; one GET /v1/models/claude-test in requests
});

test("reads the model again after a read that failed", async (t) => {
  // first read answers 529, second read 200; the second complete() succeeds
});

test("rejects with other when the read of the model takes too long", async (t) => {
  // the stub holds GET /v1/models/claude-test with never(); construct the
  // provider with modelTimeoutMs: 1 (a test-only option, see Step 3)
});

test("rejects with output_limit and the usage when the output limit cuts", async (t) => {
  // replaces "rejects with other when the output limit cuts the answer";
  // error.usage deep-equals { inputTokens: 120, outputTokens: 30 }
});

test("waits 270000 ms for an answer by default", async (t) => {
  // mock AbortSignal.timeout as test/http.test.js does, and assert that
  // the Messages call used 270000
});
```

Name `EFFORT` in the imports of the test file.

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `node --test test/provider-anthropic.test.js`
Expected: FAIL for each new test. `max_tokens` is 16000, there is no
`output_config`, there is no model read, and the default limit is 120000.

- [ ] **Step 3: Implement in `server/assistant/providers/anthropic.js`**

Remove `MAX_TOKENS` and its comment, and add `EFFORT` with a comment saying
that it's measured (Task 7 records the result). `createAnthropicProvider`
gains `modelTimeoutMs = LIST_TIMEOUT_MS` next to `timeoutMs = 270000`.
`fromApiAnswer` throws the `output_limit` error with the usage of the
answer.

- [ ] **Step 4: Run the tests to verify that they pass**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/assistant/providers/anthropic.js test/provider-anthropic.test.js
git commit -m "fix(assistant): send the output limit of the Anthropic model"
```

### Task 3: Give the OpenAI adapter the new limit and failure

**Files:**

- Modify: `server/assistant/providers/openai.js`
- Test: `test/provider-openai.test.js`

**Interfaces:**

- Consumes: `ProviderError(kind, message, { usage })`, from Task 1.
- Produces: `createOpenAIProvider` with a default `timeoutMs` of `270000`.
  An answer with `status` `incomplete` and `incomplete_details.reason`
  `max_output_tokens` rejects with `ProviderError("output_limit", "The
  answer reached the output limit", { usage })`. Every other incomplete
  answer keeps the kind `other`.

- [ ] **Step 1: Write the failing tests**

- "rejects with output_limit and the usage when the output limit cuts",
  which replaces "rejects with other when the output limit cuts the answer".
- "rejects with other when the answer is incomplete for another reason",
  with the reason `content_filter`.
- "waits 270000 ms for an answer by default".

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `node --test test/provider-openai.test.js`
Expected: FAIL. The kind is `other`, there's no usage, and the default is
120000.

- [ ] **Step 3: Implement in `fromApiAnswer` and the factory defaults of `server/assistant/providers/openai.js`**

- [ ] **Step 4: Run the tests to verify that they pass**

Run: `npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/assistant/providers/openai.js test/provider-openai.test.js
git commit -m "fix(assistant): fail an OpenAI answer that reaches the output limit"
```

### Task 4: End a conversation whose request or history is too big

**Files:**

- Modify: `server/assistant/conversations.js`
- Modify: `README.md`, the conversation shape and the `409` rows of the
  message and retry routes
- Modify: `docs/deployment.md`, the paragraph on `assistant turn failed`
- Test: `test/conversations.test.js`
- Test: `test/assistant-api.test.js`

**Interfaces:**

- Consumes: the kinds `output_limit` and `timeout`, and `error.usage`, from
  Tasks 1 to 3.
- Produces: `createConversations` with a default `turnMs` of `300_000`.
- Produces: `send` and `retry` throw
  `ConflictError("This conversation takes no more messages. Start a new conversation.")`
  when the last user message failed and `conversation.error` is `limit` or
  `too_long`. `checkFree` runs first.
- Produces: the outcome `limit` for `TurnTimedOut`, `TurnLimitError`, and a
  `ProviderError` of kind `output_limit` or `timeout`.

- [ ] **Step 1: Write the failing tests in `test/conversations.test.js`**

- Change `TURN_MS` to `300_000`, and rename "fails the turn with limit when
  the clock passes 3 minutes" to "… passes 5 minutes".
- "fails the turn with limit when the answer reaches the output limit", with
  `new ProviderError("output_limit", "…")`.
- "fails the turn with limit when a call runs out of time", with
  `new ProviderError("timeout", "…")`.
- "rejects a message after a turn that failed with limit", which expects a
  `ConflictError` with the text above and no new entry in `view(id).messages`.
- "rejects a message after a turn that failed with too_long".
- "rejects a retry after a turn that failed with limit".
- "applies the pending changes after a turn that failed with limit", where
  one turn stages a change and the next fails with `output_limit`.
- "discards the pending changes after a turn that failed with limit".
- Keep "merges a failed message into the next one for the model". It
  covers the provider failure of Review focus item 5 as it stands.
- "logs the kind and the message of a turn that failed with limit", which
  expects an `assistant turn failed` line with the kind `output_limit`, and
  `outcome: "limit"` on the `assistant turn` line.
- "logs the tokens of a call that reaches the output limit", where the
  failing call carries `usage: { inputTokens: 50, outputTokens: 16000 }`
  and the line counts it with the earlier rounds.
- "logs the message of a turn that ran out of time": a turn that fails with
  `TurnTimedOut` logs `assistant turn failed` with the `error` message and
  no `kind`.

- [ ] **Step 2: Write the failing test in `test/assistant-api.test.js`**

"returns 409 for a message after a turn that failed with limit", with the
body `{ "error": "This conversation takes no more messages. Start a new conversation." }`.

- [ ] **Step 3: Run the tests to verify that they fail**

Run: `node --test test/conversations.test.js test/assistant-api.test.js`
Expected: FAIL for each new test.

- [ ] **Step 4: Implement in `server/assistant/conversations.js`**

The counting provider catches a rejection, adds `error.usage` when it's
present, and rethrows. `answer` logs `assistant turn failed` for every
outcome except `ok` and `canceled`.

- [ ] **Step 5: Update the documentation**

`README.md`: `limit` means that the turn ran for 30 tool rounds or
5 minutes, an answer reached the output limit, or a call ran out of time.
After `limit` or `too_long`, a message or a retry returns `409`. Add this
case to the `409` rows of both routes. `docs/deployment.md`: the app logs
`assistant turn failed` for every failed turn, with the cause.

- [ ] **Step 6: Run the tests to verify that they pass**

Run: `npm run lint && npm test && npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add README.md docs/deployment.md server/assistant/conversations.js test/assistant-api.test.js test/conversations.test.js
git commit -m "fix(assistant): end a conversation whose request is too big"
```

### Task 5: Propose the menus of one week per call

**Files:**

- Modify: `server/assistant/instructions.js`, step 5 of `PLANNING`
- Test: `test/assistant-instructions.test.js`

**Interfaces:** none.

- [ ] **Step 1: Write the failing test**

"asks for the menus of one week per propose_menus call": the instructions
contain "Propose the menus with propose_menus, one call per week", and no
longer contain "all the slots of a request in one call".

- [ ] **Step 2: Run the test to verify that it fails**

Run: `node --test test/assistant-instructions.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement**

Step 5 becomes: "Propose the menus with propose_menus, one call per week,
with all the slots of that week. A slot that you don't name keeps its menu,
and an empty list of menu items empties the slot."

- [ ] **Step 4: Run the tests to verify that they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/assistant/instructions.js test/assistant-instructions.test.js
git commit -m "fix(assistant): propose the menus of one week per call"
```

### Task 6: Show a request that's too big, and block Send

**Files:**

- Modify: `public/assistant.js`, `FAILURES`, `render`, and `send`
- Test: `test/assistant-window-conversation.test.js`

**Interfaces:**

- Consumes: the view's `error` of `limit` or `too_long`, from Task 4.

In `public/assistant.js`, a conversation is closed when
`view.status === "failed"` and `FAILURES[view.error]?.action === "new"`.
While it's closed, **Send** is disabled and `send` returns early. The
message field and **Attach files** stay enabled. **Apply**, **Discard**, and
**New conversation** keep their current rules.

- [ ] **Step 1: Write the failing tests**

- Replace "says that the assistant took too long, with Retry" with "says
  that the request is too big, with New conversation only". It asserts the
  verbatim text from the global constraints and the buttons
  `["New conversation"]`.
- "disables Send after a request that's too big".
- "disables Send after a conversation that's too long".
- "keeps the message field and Attach files usable after a request that's
  too big".
- "keeps the text and the files for the next conversation after one that's
  too big": type text, attach a file, click **New conversation**, then
  assert the field and the chips.
- "shows the server's text when a message is rejected with 409": the
  window answers the message route with `409` and the body text, and shows
  it as the message's problem.

- [ ] **Step 2: Run the tests to verify that they fail**

Run: `node --test test/assistant-window-conversation.test.js`
Expected: FAIL for each new test, except the last one if the window already
shows the server's text for `409`. If it does, keep that test and note it in
the commit body.

- [ ] **Step 3: Implement**

`FAILURES.limit` becomes `{ text: <verbatim text>, action: "new" }`. Extend
the disabled rule of `parts.sendButton` and the early return of `send`.

- [ ] **Step 4: Run the tests to verify that they pass**

Run: `npm run lint && npm test && npm run typecheck && npm run test:e2e -- e2e/assistant.spec.js e2e/assistant.mobile.spec.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add public/assistant.js test/assistant-window-conversation.test.js
git commit -m "fix(ui): offer New conversation for a request that's too big"
```

### Task 7: Measure the effort with the owner

This is a manual step. It needs the owner's Anthropic API key, the real PDF
and image of the issue, and a copy of the data. It costs a few cents. Get the
owner's approval before the first run.

- [ ] **Step 1: Start the branch with a copy of the data**

Run, with the key in the environment and never on the command line or in a
file in the repository:

```bash
DATA_DIR=<copy of the data> PORT=3001 ASSISTANT_PROVIDER=anthropic ASSISTANT_MODEL=claude-haiku-5-5 ASSISTANT_API_KEY="$KEY" npm start
```

- [ ] **Step 2: Run the request of the issue three times at `medium`, then three times at `low`**

Change `EFFORT` between the two series and restart. For each run, record
the outcome, the duration, and the token counts of the `assistant turn`
line. The owner judges whether the proposed menus follow the preferences
and the attachments.

- [ ] **Step 3: Set `EFFORT` and record the measurement**

Keep `low` when its six judgments match `medium`. Otherwise keep `medium`.
The comment of `EFFORT` states the model, the date, the request, and the
durations of both series.

- [ ] **Step 4: Commit**

```bash
git add server/assistant/providers/anthropic.js
git commit -m "fix(assistant): set the measured effort"
```

Skip the commit when `EFFORT` stays `medium` and only the comment would
change. In that case, add the comment to the commit of Task 2 before the
branch is pushed for review.

### Task 8: Remove the design and the plan

- [ ] **Step 1: Delete both files and commit**

```bash
git rm docs/plans/2026-12-19-assistant-output-limit-design.md docs/plans/2026-12-19-assistant-output-limit.md
git commit -m "docs: remove the assistant output limit design and plan"
```

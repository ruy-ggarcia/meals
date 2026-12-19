import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  createAnthropicProvider,
  EFFORT,
  listAnthropicModels,
} from "../server/assistant/providers/anthropic.js";
import { ProviderError } from "../server/assistant/providers/errors.js";
import { never, refusingFetch, rejectsWithKind, stubProviderServer } from "./assistant-helpers.js";

const KEY = "sk-test-secret";
const MODEL = "claude-test";
const SYSTEM = "You plan the meals of a family.";
const TOOLS = [
  {
    name: "list_recipes",
    description: "Lists the recipe book.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
];
/** @type {import("../server/assistant/providers/types.js").Message[]} */
const HELLO = [{ role: "user", text: "Plan Monday.", attachments: [] }];

/** An answer of the Messages API with text and a tool call. */
const ANSWER = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: MODEL,
  content: [
    { type: "text", text: "Let me read the recipes." },
    { type: "tool_use", id: "toolu_1", name: "list_recipes", input: {} },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: { input_tokens: 120, output_tokens: 30 },
};

/** The model as `GET /v1/models/claude-test` returns it. */
const MODEL_INFO = {
  type: "model",
  id: MODEL,
  display_name: "Claude Test",
  created_at: "2026-11-01T00:00:00Z",
  max_input_tokens: 1000000,
  max_tokens: 128000,
  capabilities: {
    effort: {
      supported: true,
      low: { supported: true },
      medium: { supported: true },
      high: { supported: true },
      max: { supported: true },
      xhigh: { supported: true },
    },
  },
};

/** MODEL_INFO with `effort` as its effort capability. */
function withEffort(effort) {
  return { ...MODEL_INFO, capabilities: { effort } };
}

/** An error answer of the Messages API. */
function apiError(type, message) {
  return { type: "error", error: { type, message }, request_id: "req_1" };
}

/** @typedef {import("./assistant-helpers.js").StubAnswer} StubAnswer */
/** @typedef {import("./assistant-helpers.js").StubRequest} StubRequest */

/**
 * Starts a stub of the Anthropic API that answers each read of the model
 * with what `model` returns, and every other request with what `handler`
 * returns. Returns the stub's base URL, the other requests, and the reads.
 *
 * @param {import("node:test").TestContext} t
 * @param {(request: StubRequest) => StubAnswer | Promise<StubAnswer>} handler
 * @param {(request: StubRequest) => StubAnswer | Promise<StubAnswer>} [model]
 */
async function stubAnthropic(t, handler, model = () => ({ body: MODEL_INFO })) {
  /** @type {StubRequest[]} */
  const requests = [];
  /** @type {StubRequest[]} */
  const reads = [];
  const { baseUrl } = await stubProviderServer(t, (request) => {
    if (request.method === "GET" && request.url === `/v1/models/${MODEL}`) {
      reads.push(request);
      return model(request);
    }
    requests.push(request);
    return handler(request);
  });
  return { baseUrl, requests, reads };
}

/**
 * Starts a stub of the Anthropic API that answers every request of the
 * Messages API with `answer`, and returns a provider that calls it, with the
 * stub's requests and reads of the model.
 *
 * @param {import("node:test").TestContext} t
 * @param {StubAnswer} [answer]
 * @param {(request: StubRequest) => StubAnswer | Promise<StubAnswer>} [model]
 */
async function useStub(t, answer = { body: ANSWER }, model = undefined) {
  const { baseUrl, requests, reads } = await stubAnthropic(t, () => answer, model);
  const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, baseUrl });
  return { provider, requests, reads };
}

describe("server/assistant/providers/anthropic.js", () => {
  test("names the provider and the model", () => {
    const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL });
    assert.equal(provider.name, "anthropic");
    assert.equal(provider.model, MODEL);
  });

  test("posts to the Messages API with the key and the API version", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/messages");
    assert.equal(requests[0].headers["x-api-key"], KEY);
    assert.equal(requests[0].headers["anthropic-version"], "2026-10-21");
    assert.equal(requests[0].headers["content-type"], "application/json");
  });

  test("gets the model with the key and the API version", async (t) => {
    const { provider, reads } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(reads.length, 1);
    assert.equal(reads[0].headers["x-api-key"], KEY);
    assert.equal(reads[0].headers["anthropic-version"], "2026-10-21");
  });

  test("reads the model once for every call", async (t) => {
    const { provider, reads } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(reads.length, 1);
  });

  test("reads the model again after a read that failed", async (t) => {
    const answers = [{ status: 529, body: apiError("overloaded_error", "Overloaded") }];
    const { provider, reads } = await useStub(
      t,
      undefined,
      () => answers.shift() ?? { body: MODEL_INFO },
    );
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "overloaded",
    );
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(reads.length, 2);
  });

  test("rejects with other when the read of the model takes too long", async (t) => {
    const { baseUrl } = await stubAnthropic(t, () => ({ body: ANSWER }), never);
    const provider = createAnthropicProvider({
      apiKey: KEY,
      model: MODEL,
      baseUrl,
      modelTimeoutMs: 1,
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
  });

  test("rejects with the abort reason when the signal aborts the read", async (t) => {
    const controller = new AbortController();
    const reason = new Error("The turn was canceled.");
    const { baseUrl } = await stubAnthropic(
      t,
      () => ({ body: ANSWER }),
      () => {
        controller.abort(reason);
        return never();
      },
    );
    const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, baseUrl });
    const completion = provider.complete({
      system: SYSTEM,
      messages: HELLO,
      tools: TOOLS,
      signal: controller.signal,
    });
    await assert.rejects(completion, (error) => error === reason);
  });

  test("finishes the read of the model for a call after another one aborts", async (t) => {
    const controller = new AbortController();
    const read = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const { baseUrl } = await stubAnthropic(
      t,
      () => ({ body: ANSWER }),
      () => {
        read.resolve(undefined);
        return answer.promise;
      },
    );
    const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, baseUrl });
    const request = { system: SYSTEM, messages: HELLO, tools: TOOLS };
    const aborted = provider.complete({ ...request, signal: controller.signal });
    const other = provider.complete(request);
    await read.promise;
    controller.abort(new Error("The turn was canceled."));
    await assert.rejects(aborted);
    answer.resolve({ body: MODEL_INFO });
    assert.equal((await other).text, "Let me read the recipes.");
  });

  test("waits 4000 ms for the model and 270000 ms for an answer", async (t) => {
    const { provider } = await useStub(t);
    const timeout = t.mock.method(AbortSignal, "timeout");
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(
      timeout.mock.calls.map((call) => call.arguments[0]),
      [4000, 270000],
    );
  });

  test("sends the output limit of the model as max_tokens", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(requests[0].body.max_tokens, 128000);
  });

  test("rejects with other when the model has no output limit", async (t) => {
    const { provider, requests } = await useStub(t, undefined, () => ({
      body: { ...MODEL_INFO, max_tokens: null },
    }));
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.equal(error.message, "The model claude-test has no output limit, so it can't be used.");
    assert.equal(requests.length, 0);
  });

  test("sends the effort without thinking when the model supports it", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(requests[0].body.output_config, { effort: EFFORT });
    assert.equal("thinking" in requests[0].body, false);
  });

  test("leaves out the effort when the model doesn't support it", async (t) => {
    const { provider, requests } = await useStub(t, undefined, () => ({
      body: withEffort({ supported: false }),
    }));
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal("output_config" in requests[0].body, false);
  });

  test("leaves out the effort when the model lacks its level", async (t) => {
    const effort = { ...MODEL_INFO.capabilities.effort, [EFFORT]: { supported: false } };
    const { provider, requests } = await useStub(t, undefined, () => ({
      body: withEffort(effort),
    }));
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal("output_config" in requests[0].body, false);
  });

  test("leaves out the effort when the model has no capabilities", async (t) => {
    const { provider, requests } = await useStub(t, undefined, () => ({
      body: { ...MODEL_INFO, capabilities: null },
    }));
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal("output_config" in requests[0].body, false);
  });

  test("sends the model, the instructions, and the tools and no sampling", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    const { messages, ...settings } = requests[0].body;
    assert.deepEqual(settings, {
      model: MODEL,
      max_tokens: 128000,
      output_config: { effort: EFFORT },
      system: SYSTEM,
      tools: [
        {
          name: "list_recipes",
          description: "Lists the recipe book.",
          input_schema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    });
  });

  test("sends a PDF and a PNG as base64 blocks before the text", async (t) => {
    const { provider, requests } = await useStub(t);
    const attachments = [
      { name: "menu.pdf", mediaType: "application/pdf", data: "JVBERi0xLjQ=" },
      { name: "fridge.png", mediaType: "image/png", data: "iVBORw0KGgo=" },
    ];
    await provider.complete({
      system: SYSTEM,
      messages: [{ role: "user", text: "Use these.", attachments }],
      tools: TOOLS,
    });
    assert.deepEqual(requests[0].body.messages, [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
          { type: "text", text: "Use these." },
        ],
      },
    ]);
  });

  test("sends earlier tool calls and their results as blocks", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({
      system: SYSTEM,
      tools: TOOLS,
      messages: [
        ...HELLO,
        {
          role: "assistant",
          text: "Let me look.",
          toolCalls: [
            { id: "toolu_1", name: "list_recipes", input: {} },
            { id: "toolu_2", name: "propose_menus", input: null },
          ],
        },
        {
          role: "tool",
          results: [
            { id: "toolu_1", name: "list_recipes", output: '{"recipes":[]}', isError: false },
            { id: "toolu_2", name: "propose_menus", output: '{"error":"Bad"}', isError: true },
          ],
        },
        { role: "assistant", text: "There are no recipes yet.", toolCalls: [] },
      ],
    });
    assert.deepEqual(requests[0].body.messages.slice(1), [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me look." },
          { type: "tool_use", id: "toolu_1", name: "list_recipes", input: {} },
          { type: "tool_use", id: "toolu_2", name: "propose_menus", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: '{"recipes":[]}',
            is_error: false,
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: '{"error":"Bad"}',
            is_error: true,
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "There are no recipes yet." }] },
    ]);
  });

  test("leaves out an assistant message without text or tool calls", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({
      system: SYSTEM,
      tools: TOOLS,
      messages: [...HELLO, { role: "assistant", text: "", toolCalls: [] }, ...HELLO],
    });
    assert.deepEqual(
      requests[0].body.messages.map((message) => message.role),
      ["user", "user"],
    );
  });

  test("leaves out the text block of a message without text", async (t) => {
    const { provider, requests } = await useStub(t);
    const pdf = { name: "menu.pdf", mediaType: "application/pdf", data: "JVBERi0xLjQ=" };
    await provider.complete({
      system: SYSTEM,
      tools: TOOLS,
      messages: [
        { role: "user", text: "", attachments: [pdf] },
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "toolu_1", name: "list_recipes", input: {} }],
        },
      ],
    });
    const [user, assistant] = requests[0].body.messages;
    assert.deepEqual(
      user.content.map((block) => block.type),
      ["document"],
    );
    assert.deepEqual(
      assistant.content.map((block) => block.type),
      ["tool_use"],
    );
  });

  test("returns the text, the tool calls, and the usage of an answer", async (t) => {
    const { provider } = await useStub(t);
    const answer = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(answer, {
      text: "Let me read the recipes.",
      toolCalls: [{ id: "toolu_1", name: "list_recipes", input: {} }],
      usage: { inputTokens: 120, outputTokens: 30 },
    });
  });

  test("returns null input for tool arguments that aren't a JSON object", async (t) => {
    const content = [{ type: "tool_use", id: "toolu_1", name: "list_recipes", input: "{oops" }];
    const { provider } = await useStub(t, { body: { ...ANSWER, content } });
    const answer = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(answer.toolCalls, [{ id: "toolu_1", name: "list_recipes", input: null }]);
  });

  test("rejects with auth for 401 and 403", async (t) => {
    for (const status of [401, 403]) {
      const { provider } = await useStub(t, {
        status,
        body: apiError("authentication_error", "invalid x-api-key"),
      });
      await rejectsWithKind(
        provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
        "auth",
      );
    }
  });

  test("rejects with rate_limit for 429", async (t) => {
    const { provider } = await useStub(t, {
      status: 429,
      body: apiError("rate_limit_error", "Number of requests has exceeded your rate limit."),
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "rate_limit",
    );
  });

  test("rejects with overloaded for 500 and 529", async (t) => {
    for (const status of [500, 529]) {
      const { provider } = await useStub(t, {
        status,
        body: apiError("overloaded_error", "Overloaded"),
      });
      await rejectsWithKind(
        provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
        "overloaded",
      );
    }
  });

  test("rejects with too_long when the prompt is too long", async (t) => {
    const { provider } = await useStub(t, {
      status: 400,
      body: apiError(
        "invalid_request_error",
        "prompt is too long: 1000001 tokens > 1000000 maximum",
      ),
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "too_long",
    );
  });

  test("rejects with too_long for 413", async (t) => {
    const { provider } = await useStub(t, {
      status: 413,
      body: apiError("request_too_large", "Request exceeds the maximum allowed number of bytes."),
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "too_long",
    );
  });

  test("rejects with too_long when the answer fills the context window", async (t) => {
    const { provider } = await useStub(t, {
      body: { ...ANSWER, stop_reason: "model_context_window_exceeded" },
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "too_long",
    );
  });

  test("rejects with other when the model declines to answer", async (t) => {
    const { provider } = await useStub(t, { body: { ...ANSWER, stop_reason: "refusal" } });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.equal(error.message, "The model declined to answer.");
  });

  test("rejects with output_limit and the usage when the output limit cuts", async (t) => {
    const { provider } = await useStub(t, { body: { ...ANSWER, stop_reason: "max_tokens" } });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "output_limit",
    );
    assert.deepEqual(error.usage, { inputTokens: 120, outputTokens: 30 });
  });

  test("rejects with the provider's message for another error", async (t) => {
    const { provider } = await useStub(t, {
      status: 400,
      body: apiError("invalid_request_error", "messages: text content blocks must be non-empty"),
    });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.match(error.message, /text content blocks must be non-empty/);
  });

  test("rejects with the status when the error answer isn't JSON", async (t) => {
    const { provider } = await useStub(t, { status: 502, body: "<html>Bad gateway</html>" });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "overloaded",
    );
    assert.match(error.message, /HTTP 502/);
  });

  test("rejects with network when the connection is refused", async () => {
    const provider = createAnthropicProvider({
      apiKey: KEY,
      model: MODEL,
      fetch: refusingFetch,
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "network",
    );
  });

  test("rejects with timeout when the answer takes longer than the limit", async (t) => {
    const { baseUrl } = await stubAnthropic(t, never);
    const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, baseUrl, timeoutMs: 1 });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "timeout",
    );
  });

  test("rejects with the abort reason when the signal aborts", async (t) => {
    const controller = new AbortController();
    const reason = new Error("The turn was canceled.");
    const { baseUrl } = await stubAnthropic(t, () => {
      controller.abort(reason);
      return never();
    });
    const provider = createAnthropicProvider({ apiKey: KEY, model: MODEL, baseUrl });
    const completion = provider.complete({
      system: SYSTEM,
      messages: HELLO,
      tools: TOOLS,
      signal: controller.signal,
    });
    await assert.rejects(completion, (error) => error === reason);
  });

  test("never puts the key in an error message", async (t) => {
    const echo = apiError("invalid_request_error", `Bad key: ${KEY}`);
    const failures = [
      useStub(t, { status: 401, body: echo }),
      useStub(t, { status: 400, body: echo }),
      useStub(t, { status: 500, body: echo }),
      useStub(t, { body: { ...ANSWER, stop_reason: "max_tokens" } }),
    ];
    const providers = (await Promise.all(failures)).map(({ provider }) => provider);
    providers.push(createAnthropicProvider({ apiKey: KEY, model: MODEL, fetch: refusingFetch }));
    for (const provider of providers) {
      const error = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }).then(
        () => assert.fail("expected a rejection"),
        (reason) => reason,
      );
      assert.ok(error instanceof ProviderError, String(error));
      assert.ok(!error.message.includes(KEY), error.message);
      assert.ok(!error.stack.includes(KEY), error.stack);
    }
  });

  test("never puts a key with a control character in an error message", async (t) => {
    // fetch rejects such a header value with an error that quotes it.
    for (const apiKey of ["sk-test\nsecret", "sk-test\u0000secret"]) {
      const { baseUrl } = await stubAnthropic(t, () => ({ body: ANSWER }));
      const provider = createAnthropicProvider({ apiKey, model: MODEL, baseUrl });
      const error = await rejectsWithKind(
        provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
        "network",
      );
      assert.ok(!error.message.includes(apiKey), error.message);
      assert.ok(!error.stack.includes(apiKey), error.stack);
    }
  });

  test("names only the error code in a network error", async () => {
    const provider = createAnthropicProvider({
      apiKey: KEY,
      model: MODEL,
      fetch: refusingFetch,
    });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "network",
    );
    assert.equal(error.message, "Network error: ECONNREFUSED");
  });

  test("rejects with timeout when the headers take too long", async () => {
    /** @param {string | URL | Request} url */
    const fetch = async (url) => {
      if (String(url).endsWith(`/v1/models/${MODEL}`)) return Response.json(MODEL_INFO);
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

  test("keeps the provider's message whole when the key is empty", async (t) => {
    const message = "messages: text content blocks must be non-empty";
    const { baseUrl } = await stubAnthropic(t, () => ({
      status: 400,
      body: apiError("invalid_request_error", message),
    }));
    const provider = createAnthropicProvider({ apiKey: "", model: MODEL, baseUrl });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.equal(error.message, message);
  });
});

/** A model of the Models API, released at `createdAt`, with an output limit. */
function modelInfo(id, displayName, createdAt) {
  return { type: "model", id, display_name: displayName, created_at: createdAt, max_tokens: 64000 };
}

/** A page of the Models API with `models`. */
function modelPage(models, hasMore = false) {
  return {
    data: models,
    first_id: models[0]?.id ?? null,
    last_id: models.at(-1)?.id ?? null,
    has_more: hasMore,
  };
}

const OPUS = modelInfo("claude-opus-test", "Claude Opus Test", "2026-09-21T00:00:00Z");
const HAIKU = modelInfo("claude-haiku-test", "Claude Haiku Test", "2025-10-01T00:00:00Z");

/**
 * Starts a stub of the Models API that answers every request with `answer`,
 * and returns the stub's base URL and requests.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("./assistant-helpers.js").StubAnswer} [answer]
 */
function useModelsStub(t, answer = { body: modelPage([OPUS]) }) {
  return stubProviderServer(t, () => answer);
}

describe("listAnthropicModels", () => {
  test("gets the Models API with the key and the API version", async (t) => {
    const { baseUrl, requests } = await useModelsStub(t);

    await listAnthropicModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(
      requests.map(({ method, url }) => ({ method, url })),
      [{ method: "GET", url: "/v1/models?limit=1000" }],
    );
    assert.equal(requests[0].headers["x-api-key"], KEY);
    assert.equal(requests[0].headers["anthropic-version"], "2026-10-21");
  });

  test("returns each model with its display name, newest first", async (t) => {
    const SONNET = modelInfo("claude-sonnet-test", "Claude Sonnet Test", "2026-05-01T00:00:00Z");
    const { baseUrl } = await useModelsStub(t, { body: modelPage([HAIKU, OPUS, SONNET]) });

    const models = await listAnthropicModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(models, [
      { id: "claude-opus-test", name: "Claude Opus Test" },
      { id: "claude-sonnet-test", name: "Claude Sonnet Test" },
      { id: "claude-haiku-test", name: "Claude Haiku Test" },
    ]);
  });

  test("leaves out a model without an output limit", async (t) => {
    const unlimited = { ...HAIKU, max_tokens: null };
    const { baseUrl } = await useModelsStub(t, { body: modelPage([OPUS, unlimited]) });

    const models = await listAnthropicModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(
      models.map((model) => model.id),
      [OPUS.id],
    );
  });

  test("follows the next pages while the list has more", async (t) => {
    const { baseUrl, requests } = await stubProviderServer(t, ({ url }) =>
      url.includes("after_id") ? { body: modelPage([HAIKU]) } : { body: modelPage([OPUS], true) },
    );

    const models = await listAnthropicModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(
      requests.map(({ url }) => url),
      ["/v1/models?limit=1000", "/v1/models?limit=1000&after_id=claude-opus-test"],
    );
    assert.deepEqual(
      models.map(({ id }) => id),
      ["claude-opus-test", "claude-haiku-test"],
    );
  });

  test("rejects with auth for 401", async (t) => {
    const { baseUrl } = await useModelsStub(t, {
      status: 401,
      body: apiError("authentication_error", "invalid x-api-key"),
    });

    await rejectsWithKind(listAnthropicModels({ apiKey: KEY, baseUrl }), "auth");
  });

  test("rejects with timeout when the list takes longer than the limit", async (t) => {
    const { baseUrl } = await stubProviderServer(t, never);

    await rejectsWithKind(listAnthropicModels({ apiKey: KEY, baseUrl, timeoutMs: 1 }), "timeout");
  });

  test("rejects with other when the answer has no list of models", async (t) => {
    const { baseUrl } = await useModelsStub(t, { body: { data: "none" } });

    await rejectsWithKind(listAnthropicModels({ apiKey: KEY, baseUrl }), "other");
  });

  test("never puts the key in an error message", async (t) => {
    const echo = apiError("invalid_request_error", `Bad key: ${KEY}`);
    const stubs = await Promise.all([
      useModelsStub(t, { status: 401, body: echo }),
      useModelsStub(t, { status: 400, body: echo }),
      useModelsStub(t, { status: 500, body: echo }),
    ]);
    // Each list starts only when the loop awaits it, so none rejects unhandled.
    const lists = stubs.map(
      ({ baseUrl }) =>
        () =>
          listAnthropicModels({ apiKey: KEY, baseUrl }),
    );
    lists.push(() => listAnthropicModels({ apiKey: KEY, fetch: refusingFetch }));
    for (const list of lists) {
      const error = await list().then(
        () => assert.fail("expected a rejection"),
        (reason) => reason,
      );
      assert.ok(error instanceof ProviderError, String(error));
      assert.ok(!error.message.includes(KEY), error.message);
      assert.ok(!error.stack.includes(KEY), error.stack);
    }
  });
});

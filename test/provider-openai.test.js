import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ProviderError } from "../server/assistant/providers/errors.js";
import { createOpenAIProvider, listOpenAIModels } from "../server/assistant/providers/openai.js";
import { never, refusingFetch, rejectsWithKind, stubProviderServer } from "./assistant-helpers.js";

const KEY = "sk-test-secret";
const MODEL = "gpt-test";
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

/** An answer of the Responses API with reasoning, text, and a tool call. */
const ANSWER = {
  id: "resp_1",
  object: "response",
  status: "completed",
  model: MODEL,
  output: [
    { type: "reasoning", id: "rs_1", summary: [] },
    {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Let me read the recipes.", annotations: [] }],
    },
    {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "list_recipes",
      arguments: "{}",
      status: "completed",
    },
  ],
  usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
};

/** An error answer of the Responses API. */
function apiError(type, message, code = null) {
  return { error: { message, type, param: null, code } };
}

/**
 * Starts a stub of the Responses API that answers every request with
 * `answer`, and returns a provider that calls it, with the stub's requests.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("./assistant-helpers.js").StubAnswer} [answer]
 */
async function useStub(t, answer = { body: ANSWER }) {
  const { baseUrl, requests } = await stubProviderServer(t, () => answer);
  const provider = createOpenAIProvider({ apiKey: KEY, model: MODEL, baseUrl });
  return { provider, requests };
}

describe("server/assistant/providers/openai.js", () => {
  test("names the provider and the model", () => {
    const provider = createOpenAIProvider({ apiKey: KEY, model: MODEL });
    assert.equal(provider.name, "openai");
    assert.equal(provider.model, MODEL);
  });

  test("posts to the Responses API with the key as a bearer token", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "/v1/responses");
    assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(requests[0].headers["content-type"], "application/json");
  });

  test("sends the model, the instructions, and the tools and no sampling", async (t) => {
    const { provider, requests } = await useStub(t);
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    const { input, ...settings } = requests[0].body;
    assert.deepEqual(settings, {
      model: MODEL,
      instructions: SYSTEM,
      store: false,
      tools: [
        {
          type: "function",
          name: "list_recipes",
          description: "Lists the recipe book.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    });
  });

  test("sends a PDF and a PNG as data URLs before the text", async (t) => {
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
    assert.deepEqual(requests[0].body.input, [
      {
        role: "user",
        content: [
          {
            type: "input_file",
            filename: "menu.pdf",
            file_data: "data:application/pdf;base64,JVBERi0xLjQ=",
          },
          {
            type: "input_image",
            image_url: "data:image/png;base64,iVBORw0KGgo=",
            detail: "auto",
          },
          { type: "input_text", text: "Use these." },
        ],
      },
    ]);
  });

  test("sends earlier tool calls and their results as items", async (t) => {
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
            { id: "call_1", name: "list_recipes", input: {} },
            { id: "call_2", name: "propose_menus", input: null },
          ],
        },
        {
          role: "tool",
          results: [
            { id: "call_1", name: "list_recipes", output: '{"recipes":[]}', isError: false },
            { id: "call_2", name: "propose_menus", output: '{"error":"Bad"}', isError: true },
          ],
        },
        { role: "assistant", text: "There are no recipes yet.", toolCalls: [] },
      ],
    });
    assert.deepEqual(requests[0].body.input.slice(1), [
      { role: "assistant", content: "Let me look." },
      { type: "function_call", call_id: "call_1", name: "list_recipes", arguments: "{}" },
      { type: "function_call", call_id: "call_2", name: "propose_menus", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: '{"recipes":[]}' },
      { type: "function_call_output", call_id: "call_2", output: '{"error":"Bad"}' },
      { role: "assistant", content: "There are no recipes yet." },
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
      requests[0].body.input.map((item) => item.role),
      ["user", "user"],
    );
  });

  test("leaves out the text of a message without text", async (t) => {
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
          toolCalls: [{ id: "call_1", name: "list_recipes", input: {} }],
        },
      ],
    });
    const [user, ...rest] = requests[0].body.input;
    assert.deepEqual(
      user.content.map((part) => part.type),
      ["input_file"],
    );
    assert.deepEqual(
      rest.map((item) => item.type),
      ["function_call"],
    );
  });

  test("returns the text, the tool calls, and the usage of an answer", async (t) => {
    const { provider } = await useStub(t);
    const answer = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(answer, {
      text: "Let me read the recipes.",
      toolCalls: [{ id: "call_1", name: "list_recipes", input: {} }],
      usage: { inputTokens: 120, outputTokens: 30 },
    });
  });

  test("returns null input for tool arguments that aren't valid JSON", async (t) => {
    const call = { ...ANSWER.output[2], arguments: '{"menus": [' };
    const { provider } = await useStub(t, { body: { ...ANSWER, output: [call] } });
    const answer = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(answer.toolCalls, [{ id: "call_1", name: "list_recipes", input: null }]);
  });

  test("returns null input for tool arguments that aren't a JSON object", async (t) => {
    for (const text of ["[1, 2]", "42", '"menus"', "null"]) {
      const call = { ...ANSWER.output[2], arguments: text };
      const { provider } = await useStub(t, { body: { ...ANSWER, output: [call] } });
      const answer = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
      assert.deepEqual(
        answer.toolCalls,
        [{ id: "call_1", name: "list_recipes", input: null }],
        text,
      );
    }
  });

  test("rejects with auth for 401 and 403", async (t) => {
    for (const status of [401, 403]) {
      const { provider } = await useStub(t, {
        status,
        body: apiError("invalid_request_error", "Incorrect API key provided."),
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
      body: apiError("requests", "Rate limit reached.", "rate_limit_exceeded"),
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "rate_limit",
    );
  });

  test("rejects with overloaded for 500 and 503", async (t) => {
    for (const status of [500, 503]) {
      const { provider } = await useStub(t, {
        status,
        body: apiError("server_error", "The server had an error.", "server_error"),
      });
      await rejectsWithKind(
        provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
        "overloaded",
      );
    }
  });

  test("rejects with too_long when the input exceeds the context window", async (t) => {
    const { provider } = await useStub(t, {
      status: 400,
      body: apiError(
        "invalid_request_error",
        "Your input exceeds the context window of this model. Please adjust your input and try again.",
        "context_length_exceeded",
      ),
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "too_long",
    );
  });

  test("rejects with other when the model declines to answer", async (t) => {
    const refusal = {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "I can't help with that." }],
    };
    const { provider } = await useStub(t, { body: { ...ANSWER, output: [refusal] } });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.equal(error.message, "The model declined to answer.");
  });

  test("rejects with output_limit and the usage when the output limit cuts", async (t) => {
    const { provider } = await useStub(t, {
      body: {
        ...ANSWER,
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
    });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "output_limit",
    );
    assert.deepEqual(error.usage, { inputTokens: 120, outputTokens: 30 });
  });

  test("rejects with other when the answer is incomplete for another reason", async (t) => {
    const { provider } = await useStub(t, {
      body: {
        ...ANSWER,
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      },
    });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
  });

  test("waits 270000 ms for an answer by default", async (t) => {
    const { provider } = await useStub(t);
    const timeout = t.mock.method(AbortSignal, "timeout");
    await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS });
    assert.deepEqual(
      timeout.mock.calls.map((call) => call.arguments[0]),
      [270000],
    );
  });

  test("rejects with the provider's message for another error", async (t) => {
    const { provider } = await useStub(t, {
      status: 400,
      body: apiError("invalid_request_error", "Invalid value for 'input'.", "invalid_value"),
    });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.match(error.message, /Invalid value for 'input'/);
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
    const provider = createOpenAIProvider({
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
    const { baseUrl } = await stubProviderServer(t, never);
    const provider = createOpenAIProvider({ apiKey: KEY, model: MODEL, baseUrl, timeoutMs: 1 });
    await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "timeout",
    );
  });

  test("rejects with the abort reason when the signal aborts", async (t) => {
    const controller = new AbortController();
    const reason = new Error("The turn was canceled.");
    const { baseUrl } = await stubProviderServer(t, () => {
      controller.abort(reason);
      return never();
    });
    const provider = createOpenAIProvider({ apiKey: KEY, model: MODEL, baseUrl });
    const completion = provider.complete({
      system: SYSTEM,
      messages: HELLO,
      tools: TOOLS,
      signal: controller.signal,
    });
    await assert.rejects(completion, (error) => error === reason);
  });

  test("never puts the key in an error message", async (t) => {
    // The Responses API echoes a masked key in a 401, such as sk-test-****cret.
    const masked = apiError(
      "invalid_request_error",
      "Incorrect API key provided: sk-test-****cret.",
    );
    const echo = apiError("invalid_request_error", `Bad key: ${KEY}`);
    const failures = [
      useStub(t, { status: 401, body: masked }),
      useStub(t, { status: 401, body: echo }),
      useStub(t, { status: 400, body: echo }),
      useStub(t, { status: 500, body: echo }),
      useStub(t, {
        body: {
          ...ANSWER,
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      }),
    ];
    const providers = (await Promise.all(failures)).map(({ provider }) => provider);
    providers.push(createOpenAIProvider({ apiKey: KEY, model: MODEL, fetch: refusingFetch }));
    for (const provider of providers) {
      const error = await provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }).then(
        () => assert.fail("expected a rejection"),
        (reason) => reason,
      );
      assert.ok(error instanceof ProviderError, String(error));
      for (const text of [error.message, error.stack]) {
        assert.ok(!text.includes(KEY), text);
        assert.ok(!text.includes("sk-test-****cret"), text);
      }
    }
  });

  test("never puts a key with a control character in an error message", async (t) => {
    // fetch rejects such a header value with an error that quotes it.
    for (const apiKey of ["sk-test\nsecret", "sk-test\u0000secret"]) {
      const { baseUrl } = await stubProviderServer(t, () => ({ body: ANSWER }));
      const provider = createOpenAIProvider({ apiKey, model: MODEL, baseUrl });
      const error = await rejectsWithKind(
        provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
        "network",
      );
      assert.ok(!error.message.includes(apiKey), error.message);
      assert.ok(!error.stack.includes(apiKey), error.stack);
    }
  });

  test("names only the error code in a network error", async () => {
    const provider = createOpenAIProvider({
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

  test("keeps the provider's message whole when the key is empty", async (t) => {
    const message = "Invalid value for 'input'.";
    const { baseUrl } = await stubProviderServer(t, () => ({
      status: 400,
      body: apiError("invalid_request_error", message, "invalid_value"),
    }));
    const provider = createOpenAIProvider({ apiKey: "", model: MODEL, baseUrl });
    const error = await rejectsWithKind(
      provider.complete({ system: SYSTEM, messages: HELLO, tools: TOOLS }),
      "other",
    );
    assert.equal(error.message, message);
  });
});

/** A model of the Models API, created at `created` seconds after the epoch. */
function model(id, created = 1700000000) {
  return { id, object: "model", created, owned_by: "system" };
}

/** The answer of the Models API with `models`. */
function modelList(models) {
  return { object: "list", data: models };
}

/**
 * Starts a stub of the Models API that answers every request with `answer`,
 * and returns the stub's base URL and requests.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("./assistant-helpers.js").StubAnswer} [answer]
 */
function useModelsStub(t, answer = { body: modelList([model("gpt-test")]) }) {
  return stubProviderServer(t, () => answer);
}

describe("listOpenAIModels", () => {
  test("gets the Models API with the key as a bearer token", async (t) => {
    const { baseUrl, requests } = await useModelsStub(t);

    await listOpenAIModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(
      requests.map(({ method, url }) => ({ method, url })),
      [{ method: "GET", url: "/v1/models" }],
    );
    assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
  });

  test("keeps only the models that can chat", async (t) => {
    const ids = [
      "chatgpt-4o-latest",
      "dall-e-3",
      "davinci-002",
      "gpt-4o-audio-preview",
      "gpt-4o-mini-transcribe",
      "gpt-4o-mini-tts",
      "gpt-4o-search-preview",
      "gpt-5.5",
      "gpt-image-1",
      "gpt-realtime",
      "o3",
      "o4-mini",
      "omni-moderation-latest",
      "text-embedding-3-small",
      "whisper-1",
    ];
    const { baseUrl } = await useModelsStub(t, { body: modelList(ids.map((id) => model(id))) });

    const models = await listOpenAIModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(
      models.map(({ id }) => id),
      ["gpt-5.5", "o3", "o4-mini"],
    );
  });

  test("returns each model named by its ID, newest first", async (t) => {
    const { baseUrl } = await useModelsStub(t, {
      body: modelList([model("gpt-old", 100), model("gpt-new", 300), model("o9-mid", 200)]),
    });

    const models = await listOpenAIModels({ apiKey: KEY, baseUrl });

    assert.deepEqual(models, [
      { id: "gpt-new", name: "gpt-new" },
      { id: "o9-mid", name: "o9-mid" },
      { id: "gpt-old", name: "gpt-old" },
    ]);
  });

  test("returns no models when none of them can chat", async (t) => {
    const { baseUrl } = await useModelsStub(t, { body: modelList([model("whisper-1")]) });

    assert.deepEqual(await listOpenAIModels({ apiKey: KEY, baseUrl }), []);
  });

  test("rejects with auth for 401", async (t) => {
    const { baseUrl } = await useModelsStub(t, {
      status: 401,
      body: apiError("invalid_request_error", "Incorrect API key provided: sk-test-****cret."),
    });

    await rejectsWithKind(listOpenAIModels({ apiKey: KEY, baseUrl }), "auth");
  });

  test("rejects with timeout when the list takes longer than the limit", async (t) => {
    const { baseUrl } = await stubProviderServer(t, never);

    await rejectsWithKind(listOpenAIModels({ apiKey: KEY, baseUrl, timeoutMs: 1 }), "timeout");
  });

  test("rejects with other when the answer has no list of models", async (t) => {
    const { baseUrl } = await useModelsStub(t, { body: { object: "list" } });

    await rejectsWithKind(listOpenAIModels({ apiKey: KEY, baseUrl }), "other");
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
          listOpenAIModels({ apiKey: KEY, baseUrl }),
    );
    lists.push(() => listOpenAIModels({ apiKey: KEY, fetch: refusingFetch }));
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

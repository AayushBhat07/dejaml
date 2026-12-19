import http, { type ServerResponse } from "node:http";
import { inspect } from "node:util";

import type { EndpointTransport, Resolver } from "@dejaml/net-guard";
import { afterEach, describe, expect, it } from "vitest";

import { nativeRuntimeUrlViolation } from "../native-guard.js";
import {
  GOOGLE_BASE_URL,
  ProviderConfigError,
  createChatProvider,
  loadProviderConfig,
  providerRoute,
  publicProviders,
  type CreateChatProviderOptions,
} from "./registry.js";
import { startLocalServer, type ServerHit } from "./test-helpers.js";
import type { ChatRequest } from "./types.js";

/*
 * Google Gemini through Google's own OpenAI-compatible endpoint, fixed in
 * code. Like the Cheaper Inference tests, these drive the real guarded fetch
 * with resolver and transport seams that send the socket to a local stand-in
 * server. No real key is used and nothing leaves the machine.
 */

const KEY = "AIza-test-FIXTURE-google-0001";
const MODEL = "gemini-4-hydrogen";
const ENV = { DEJAML_GOOGLE_API_KEY: KEY };
const SIGNATURE = "CsYBAXLI2nw-fixture-signature";

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

function request(over: Partial<ChatRequest> = {}): ChatRequest {
  return { model: MODEL, system: "", messages: [{ role: "user", content: "hi" }], tools: [], maxOutputTokens: 64, ...over };
}

async function endpoint(handle: (res: ServerResponse, hit: ServerHit, index: number) => void) {
  const server = await startLocalServer((_req, res, hit) => handle(res, hit, server.hits.length - 1));
  close = server.close;
  const addressed: string[] = [];
  const resolved: string[] = [];
  const resolver: Resolver = async (hostname) => {
    resolved.push(hostname);
    return [{ address: "127.0.0.1", family: 4 }];
  };
  const transport: EndpointTransport = (options, callback) => {
    addressed.push(`${String(options.protocol)}//${String(options.hostname)}:${Number(options.port)}${String(options.path)}`);
    const { lookup: _lookup, servername: _servername, ...rest } = options;
    return http.request({ ...rest, protocol: "http:", hostname: "127.0.0.1", port: server.port, family: 4 }, callback);
  };
  const netGuard: NonNullable<CreateChatProviderOptions["netGuard"]> = { resolver, transport, addressPolicy: () => true };
  return { server, addressed, resolved, netGuard };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** A Gemini tool-call turn: the first call carries the thought signature; thinking tokens appear only in total_tokens. */
const COMPLETION = {
  id: "gemini-fixture-0001",
  object: "chat.completion",
  model: MODEL,
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_g_1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"README.md"}' },
            extra_content: { google: { thought_signature: SIGNATURE } },
          },
          { id: "call_g_2", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } },
        ],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1300 },
};

describe("Google Gemini configuration", () => {
  it("is offered with gemini-4-hydrogen by default once its key is set, and hides key, host and route from the browser", () => {
    const config = loadProviderConfig(ENV);
    expect(publicProviders(config)).toEqual([{ id: "google", label: "Google Gemini", models: [MODEL] }]);
    const text = JSON.stringify(publicProviders(config));
    for (const hidden of [KEY, "googleapis.com", "baseUrl", "route"]) expect(text).not.toContain(hidden);
    expect(config.providers.find((p) => p.id === "google")).toMatchObject({
      kind: "openai_compatible",
      route: "official",
      baseUrl: GOOGLE_BASE_URL,
    });
    expect(publicProviders(loadProviderConfig({ DEJAML_GOOGLE_MODELS: MODEL }))).toEqual([]);
    expect(publicProviders(loadProviderConfig({ ...ENV, DEJAML_GOOGLE_MODELS: `${MODEL}, gemini-3.8-flash` }))[0]?.models).toEqual([
      MODEL,
      "gemini-3.8-flash",
    ]);
  });

  it("is listed after Anthropic and Cheaper Inference, so Claude stays the default", () => {
    const config = loadProviderConfig({
      ...ENV,
      DEJAML_ANTHROPIC_API_KEY: "sk-ant-test-FIXTURE-order-0001",
      DEJAML_CHEAPER_INFERENCE_API_KEY: "ci-test-key-000000",
    });
    expect(publicProviders(config).map((p) => p.id)).toEqual(["anthropic", "cheaper_inference", "google"]);
  });

  it("has no setting that changes its endpoint, and refuses a malformed key without echoing it", () => {
    for (const name of ["DEJAML_GOOGLE_BASE_URL", "DEJAML_GOOGLE_URL", "DEJAML_GOOGLE_ENDPOINT"]) {
      expect(() => loadProviderConfig({ ...ENV, [name]: "https://evil.example.test/v1" })).toThrow(
        /is not supported: the Google Gemini endpoint is fixed at https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai/,
      );
    }
    try {
      loadProviderConfig({ DEJAML_GOOGLE_API_KEY: "AIza test key" });
      throw new Error("expected ProviderConfigError");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderConfigError);
      expect((err as Error).message).toContain("DEJAML_GOOGLE_API_KEY is not a valid API key");
      expect((err as Error).message).not.toContain("AIza test key");
    }
  });

  it("is reported as Google's official API and passes the native-runtime guard", () => {
    const google = loadProviderConfig(ENV).providers.find((p) => p.id === "google")!;
    expect(providerRoute(google)).toEqual({
      id: "google",
      kind: "openai_compatible",
      endpointHost: "generativelanguage.googleapis.com",
      official: true,
      route: "official",
      https: true,
    });
    expect(nativeRuntimeUrlViolation(new URL(`${GOOGLE_BASE_URL}/chat/completions`))).toBeUndefined();
  });

  it("never reveals its key through serialization or util.inspect", () => {
    const config = loadProviderConfig(ENV);
    const provider = createChatProvider(config, "google", MODEL);
    for (const text of [
      JSON.stringify(config),
      inspect(config, { depth: 10, showHidden: true }),
      JSON.stringify(provider),
      inspect(provider),
    ]) {
      expect(text).not.toContain(KEY);
    }
  });
});

describe("Google Gemini over the guarded fetch", () => {
  it("sends to Google's endpoint with the key and max_tokens, keeps thought signatures, and counts thinking tokens as output", async () => {
    const ep = await endpoint((res) => json(res, 200, COMPLETION));
    const config = loadProviderConfig({
      ...ENV,
      DEJAML_MODEL_PRICES: JSON.stringify({ [MODEL]: { inputPerMTok: 1.5, outputPerMTok: 7.5 } }),
    });
    const res = await createChatProvider(config, "google", MODEL, { netGuard: ep.netGuard }).chat(request());
    expect(ep.resolved).toEqual(["generativelanguage.googleapis.com"]);
    expect(ep.addressed).toEqual(["https://generativelanguage.googleapis.com:443/v1beta/openai/chat/completions"]);
    const hit = ep.server.hits[0]!;
    expect(hit.headers["authorization"]).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(hit.body);
    // The turn's 64 tokens plus the default headroom for hidden thinking; no reasoning_effort unless set.
    expect(body).toMatchObject({ model: MODEL, max_tokens: 64 + 24_576 });
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(res.toolCalls).toEqual([
      {
        id: "call_g_1",
        name: "read_file",
        input: { path: "README.md" },
        rawInput: '{"path":"README.md"}',
        extraContent: { google: { thought_signature: SIGNATURE } },
      },
      { id: "call_g_2", name: "list_dir", input: { path: "." }, rawInput: '{"path":"."}' },
    ]);
    // 300 thinking tokens are in total_tokens only; Google bills them as output.
    expect(res.usage).toEqual({ inputTokens: 1000, outputTokens: 300 });
    expect(res.costUsd).toBeCloseTo((1000 * 1.5 + 300 * 7.5) / 1_000_000, 9);
  });

  it("takes the thinking headroom and reasoning effort from the environment, and refuses bad values", async () => {
    const ep = await endpoint((res) => json(res, 200, COMPLETION));
    const config = loadProviderConfig({ ...ENV, DEJAML_GOOGLE_THINKING_TOKENS: "0", DEJAML_GOOGLE_REASONING_EFFORT: "low" });
    await createChatProvider(config, "google", MODEL, { netGuard: ep.netGuard }).chat(request());
    expect(JSON.parse(ep.server.hits[0]!.body)).toMatchObject({ max_tokens: 64, reasoning_effort: "low" });
    for (const bad of [
      { DEJAML_GOOGLE_THINKING_TOKENS: "70000" },
      { DEJAML_GOOGLE_THINKING_TOKENS: "-1" },
      { DEJAML_GOOGLE_REASONING_EFFORT: "max" },
    ]) {
      expect(() => loadProviderConfig({ ...ENV, ...bad })).toThrow(ProviderConfigError);
    }
  });

  it("echoes the thought signature back on the next turn, exactly where it arrived", async () => {
    const ep = await endpoint((res) =>
      json(res, 200, { ...COMPLETION, choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }] }),
    );
    const provider = createChatProvider(loadProviderConfig(ENV), "google", MODEL, { netGuard: ep.netGuard });
    await provider.chat(
      request({
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            text: null,
            toolCalls: [
              {
                id: "call_g_1",
                name: "read_file",
                input: { path: "README.md" },
                rawInput: '{"path":"README.md"}',
                extraContent: { google: { thought_signature: SIGNATURE } },
              },
              { id: "call_g_2", name: "list_dir", input: { path: "." }, rawInput: '{"path":"."}' },
            ],
          },
          { role: "tool", toolCallId: "call_g_1", name: "read_file", content: "# readme", isError: false },
          { role: "tool", toolCallId: "call_g_2", name: "list_dir", content: "README.md", isError: false },
        ],
      }),
    );
    const sent = JSON.parse(ep.server.hits[0]!.body).messages[1];
    expect(sent.tool_calls[0]).toEqual({
      id: "call_g_1",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' },
      extra_content: { google: { thought_signature: SIGNATURE } },
    });
    expect(sent.tool_calls[1]).not.toHaveProperty("extra_content");
  });

  it("keeps the thought signature from a streamed tool call", async () => {
    const chunks = [
      {
        id: "s1",
        model: MODEL,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_s_1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a"}' },
                  extra_content: { google: { thought_signature: SIGNATURE } },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { id: "s1", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { id: "s1", model: MODEL, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 25 } },
    ];
    const ep = await endpoint((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
    });
    const provider = createChatProvider(loadProviderConfig(ENV), "google", MODEL, { netGuard: ep.netGuard });
    const res = await provider.chat(request({ stream: true }));
    expect(res.toolCalls).toEqual([
      {
        id: "call_s_1",
        name: "read_file",
        input: { path: "a" },
        rawInput: '{"path":"a"}',
        extraContent: { google: { thought_signature: SIGNATURE } },
      },
    ]);
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 15 });
  });
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  FakeEmbedder, HttpEmbedder, HybridEmbedder, NanoEmbedder, VOYAGE_4, embedderTitle, getEmbedder, type Embedder,
} from "../src/knowledge/embedder.js";

const vector = new Array(1024).fill(0.5);
const answer = (n: number) => new Response(JSON.stringify({ data: Array.from({ length: n }, () => ({ embedding: vector })) }), { status: 200 });
const status = (s: number) => new Response("no", { status: s });

let fetchMock: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;
let now = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Past the pause of the test before.
  vi.setSystemTime(now += 3_600_000);
  fetchMock = vi.fn(async (_url: string, init: RequestInit) => answer(JSON.parse(init.body as string).input.length));
  vi.stubGlobal("fetch", fetchMock);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function setup(key = "key-123", model = "voyage-4-large") {
  const local = new FakeEmbedder(4);
  const localEmbed = vi.spyOn(local as Embedder, "embed");
  vi.stubEnv("VOYAGE_API_KEY", key);
  vi.stubEnv("VOYAGE_MODEL", model);
  return { hybrid: new HybridEmbedder(local), localEmbed };
}

test("a question goes to the local model and never to Voyage", async () => {
  const { hybrid, localEmbed } = setup();
  await hybrid.embed(["where is it"], "query", 1_500);
  expect(localEmbed).toHaveBeenCalledWith(["where is it"], "query", 1_500);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the request for documents", async () => {
  const { hybrid, localEmbed } = setup("key-123", "voyage-4-lite");
  expect(await hybrid.embed(["a", " "])).toEqual([vector, vector]);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("https://api.voyageai.com/v1/embeddings");
  expect(init.headers.Authorization).toBe("Bearer key-123");
  expect(JSON.parse(init.body)).toEqual({ input: ["a", "."], model: "voyage-4-lite", input_type: "document", output_dimension: 1024 });
  expect([hybrid.model, hybrid.dim]).toEqual([VOYAGE_4.model, 2048]);
  expect(localEmbed).not.toHaveBeenCalled();
});

test("a lost connection is tried once more", async () => {
  const { hybrid, localEmbed } = setup();
  fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
  expect(await hybrid.embed(["a"])).toEqual([vector]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(localEmbed).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

test.each([503, 429])("%i: the local model does the same texts, and Voyage is left alone for five minutes", async (code) => {
  const { hybrid, localEmbed } = setup();
  fetchMock.mockResolvedValueOnce(status(code));
  await hybrid.embed(["a", "b"]);
  expect(localEmbed).toHaveBeenCalledWith(["a", "b"]);
  const second = setup();
  await second.hybrid.embed(["c"]);
  expect(second.localEmbed).toHaveBeenCalledWith(["c"]);
  vi.setSystemTime(Date.now() + 299_000);
  await hybrid.embed(["d"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 2_000);
  await hybrid.embed(["e"]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(`voyage embed failed: ${code}, the local model does the documents for 5 minutes`);
});

test("400: the local model does these texts and the next request goes to Voyage", async () => {
  const { hybrid, localEmbed } = setup();
  fetchMock.mockResolvedValueOnce(status(400));
  await hybrid.embed(["a"]);
  expect(localEmbed).toHaveBeenCalledWith(["a"]);
  await hybrid.embed(["b"]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(localEmbed).toHaveBeenCalledTimes(1);
});

test("a wrong number of vectors goes to the local model", async () => {
  const { hybrid, localEmbed } = setup();
  fetchMock.mockResolvedValueOnce(answer(1));
  await hybrid.embed(["a", "b"]);
  expect(localEmbed).toHaveBeenCalledWith(["a", "b"]);
  expect(warn.mock.calls[0][0]).toContain("1 vectors for 2 texts");
});

test("the log line has the cause and neither the text nor the key", async () => {
  const { hybrid } = setup("sk-secret\nx");
  const lost = () => new TypeError(`fetch failed for Bearer sk-secret\nx`, { cause: { code: "ECONNRESET" } });
  fetchMock.mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost());
  await hybrid.embed(["private words"]);
  expect(warn).toHaveBeenCalledTimes(1);
  const line = String(warn.mock.calls[0][0]);
  expect(line).toContain("(ECONNRESET)");
  expect(line).not.toContain("private words");
  expect(line).not.toContain("sk-secret");
});

test("a key that is removed is not used by an instance that already exists", async () => {
  const { hybrid, localEmbed } = setup();
  await hybrid.embed(["a"]);
  vi.stubEnv("VOYAGE_API_KEY", "");
  await hybrid.embed(["b"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(localEmbed).toHaveBeenCalledWith(["b"]);
});

test("a long document goes to Voyage in requests of 100 texts", async () => {
  const { hybrid, localEmbed } = setup();
  expect(await hybrid.embed(Array.from({ length: 250 }, (_, i) => `t${i}`))).toHaveLength(250);
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).input.length)).toEqual([100, 100, 50]);
  expect(localEmbed).not.toHaveBeenCalled();
});

test("a key that is removed between two requests of one document stops the sending", async () => {
  const { hybrid, localEmbed } = setup();
  const texts = Array.from({ length: 150 }, (_, i) => `t${i}`);
  fetchMock.mockImplementationOnce(async () => { vi.stubEnv("VOYAGE_API_KEY", ""); return answer(100); });
  await hybrid.embed(texts);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(localEmbed).toHaveBeenCalledWith(texts);
});

function env(vars: Record<string, string | undefined>) {
  for (const k of ["EMBED_PROVIDER", "VOYAGE_API_KEY", "VOYAGE_MODEL", "EMBED_MODEL", "EMBED_DIM", "EMBED_HTTP_URL"]) vi.stubEnv(k, vars[k]);
  return getEmbedder();
}

test.each([
  [{}, "voyage-4-nano (local)"],
  [{ VOYAGE_API_KEY: "" }, "voyage-4-nano (local)"],
  [{ EMBED_PROVIDER: "local" }, "voyage-4-nano (local)"],
  [{ EMBED_PROVIDER: "local", VOYAGE_API_KEY: "k" }, "voyage-4-nano (local)"],
  [{ EMBED_PROVIDER: "voyage" }, "voyage-4-nano (local)"],
  [{ VOYAGE_MODEL: "voyage-4" }, "voyage-4-nano (local)"],
  [{ VOYAGE_API_KEY: "k" }, "voyage-4-large, questions local"],
  [{ VOYAGE_API_KEY: "k", VOYAGE_MODEL: "voyage-4" }, "voyage-4, questions local"],
  [{ VOYAGE_API_KEY: "k", VOYAGE_MODEL: "voyage-3" }, "voyage-4-large, questions local"],
  [{ VOYAGE_API_KEY: "k", VOYAGE_MODEL: "voyage-code-" + "3" }, "voyage-4-large, questions local"],
  [{ VOYAGE_API_KEY: "k", EMBED_MODEL: "voyage-4-lite" }, "voyage-4-lite, questions local"],
  [{ EMBED_PROVIDER: "voyage", VOYAGE_API_KEY: "k", EMBED_MODEL: "not-a-model" }, "voyage-4-large, questions local"],
  [{ EMBED_PROVIDER: "fake", VOYAGE_API_KEY: "k" }, "fake"],
  [{ EMBED_PROVIDER: "http", EMBED_MODEL: "bge-m3", EMBED_HTTP_URL: "http://h" }, "bge-m3"],
] as [Record<string, string>, string][])("getEmbedder and embedderTitle for %o", (vars, title) => {
  const e = env(vars);
  expect(embedderTitle()).toBe(title);
  if (title.startsWith("voyage-4-nano")) expect(e).toBeInstanceOf(NanoEmbedder);
  if (title.endsWith("questions local")) expect(e).toBeInstanceOf(HybridEmbedder);
  if (title === "bge-m3") expect(e).toBeInstanceOf(HttpEmbedder);
  if (title !== "fake" && title !== "bge-m3") expect([e.model, e.dim]).toEqual([VOYAGE_4.model, 2048]);
});

test("an unknown provider is an error", () => {
  expect(() => env({ EMBED_PROVIDER: "openai" })).toThrow("unsupported EMBED_PROVIDER: openai");
});

test("the Voyage model setting without a key keeps the local model", async () => {
  const { setSetting, deleteSetting } = await import("../src/services/settings.js");
  env({});
  try {
    await setSetting("voyage.model", "voyage-4-lite");
    expect(getEmbedder()).toBeInstanceOf(NanoEmbedder);
    vi.stubEnv("VOYAGE_API_KEY", "k");
    expect(embedderTitle()).toBe("voyage-4-lite, questions local");
  } finally { await deleteSetting("voyage.model"); }
});

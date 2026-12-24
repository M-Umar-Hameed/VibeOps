import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  FakeEmbedder, LocalEmbedder, VoyageEmbedder, VoyageWithLocalFallback,
  getEmbedder, resetVoyageFallback, resetVoyageThrottle,
} from "../src/knowledge/embedder.js";

beforeEach(() => { resetVoyageFallback(); resetVoyageThrottle(); process.env.VOYAGE_MIN_INTERVAL_MS = "0"; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); delete process.env.VOYAGE_MIN_INTERVAL_MS; });

const answer = (vecs: number[][]) =>
  new Response(JSON.stringify({ data: vecs.map((embedding) => ({ embedding })) }), { status: 200 });
const lost = () => new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
const voyageWithLocal = () => {
  const local = new FakeEmbedder(384);
  const localEmbed = vi.spyOn(local, "embed");
  return { w: new VoyageWithLocalFallback(new VoyageEmbedder("voyage-3", "k"), () => local), localEmbed };
};

test("voyage failure -> local fallback, local-tagged, sticky, single warn", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429, headers: { "retry-after": "0" } })));

  const primary = new VoyageEmbedder("voyage-3", "k");   // model voyage-3, dim 1024
  const local = new FakeEmbedder(384);                    // stands in for LocalEmbedder
  const localEmbed = vi.spyOn(local, "embed");
  const w = new VoyageWithLocalFallback(primary, () => local);

  const [v1] = await w.embed(["doc a"]);
  expect(v1).toHaveLength(384);          // local vector, not voyage 1024
  expect(w.model).toBe("fake");          // local tag, NEVER voyage
  expect(w.dim).toBe(384);
  expect(localEmbed).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(2);

  (fetch as any).mockClear();
  await w.embed(["doc b"]);              // subsequent call skips voyage
  expect(fetch).not.toHaveBeenCalled();
  expect(localEmbed).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledTimes(2); // no per-doc spam
});

test("an embedder made during the fallback uses Voyage after it", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await new VoyageWithLocalFallback(new VoyageEmbedder("voyage-3", "k"), () => new FakeEmbedder(384)).embed(["x"]);

  vi.stubEnv("EMBED_PROVIDER", "voyage");
  vi.stubEnv("VOYAGE_MODEL", "voyage-3");
  vi.stubEnv("VOYAGE_API_KEY", "k");
  vi.spyOn(LocalEmbedder.prototype, "embed").mockImplementation(async (texts) => texts.map(() => new Array(1024).fill(0)));
  const held = getEmbedder();
  expect([held.model, held.dim]).toEqual(["all-MiniLM-L6-v2", 384]);

  resetVoyageFallback();
  vi.stubGlobal("fetch", vi.fn(async () => answer([new Array(1024).fill(0.5)])));
  const [v] = await held.embed(["y"]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(v[0]).toBe(0.5);
  expect([held.model, held.dim]).toEqual(["voyage-3", 1024]);
});

test("re-probes voyage after the cooldown window expires", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Cooldown 0: the failure sets voyageFallbackUntil = now + 0, so the very next
  // call is already past the window and must re-probe the primary.
  process.env.VIBEOPS_VOYAGE_COOLDOWN_MS = "0";
  resetVoyageFallback();
  try {
    let calls = 0;
    const primary = new FakeEmbedder(1024);
    primary.model = "fake-primary";
    vi.spyOn(primary, "embed").mockImplementation(async (texts: string[]) => {
      calls++;
      if (calls === 1) throw new Error("voyage embed failed: 503");
      return texts.map(() => new Array(1024).fill(0.1));
    });
    const local = new FakeEmbedder(384);
    const localEmbed = vi.spyOn(local, "embed");
    const w = new VoyageWithLocalFallback(primary, () => local);

    const [a] = await w.embed(["first"]);   // primary throws -> local
    expect(a).toHaveLength(384);
    expect(localEmbed).toHaveBeenCalledTimes(1);

    const [b] = await w.embed(["second"]);  // window already expired -> primary retried
    expect(b).toHaveLength(1024);           // voyage vector, recovered
    expect(calls).toBe(2);                  // primary was probed again
    expect(localEmbed).toHaveBeenCalledTimes(1); // local not used the second time
    expect([w.model, w.dim]).toEqual(["fake-primary", 1024]);
  } finally {
    delete process.env.VIBEOPS_VOYAGE_COOLDOWN_MS;
    resetVoyageFallback();
  }
});

test("does NOT re-probe voyage while still inside the cooldown window", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.env.VIBEOPS_VOYAGE_COOLDOWN_MS = "600000"; // 10 min: far longer than the test
  resetVoyageFallback();
  try {
    const primary = new FakeEmbedder(1024);
    const primaryEmbed = vi.spyOn(primary, "embed").mockImplementation(async () => { throw new Error("voyage embed failed: 503"); });
    const local = new FakeEmbedder(384);
    const w = new VoyageWithLocalFallback(primary, () => local);

    await w.embed(["first"]);               // trips cooldown
    expect(primaryEmbed).toHaveBeenCalledTimes(1);
    await w.embed(["second"]);              // inside window -> no re-probe
    expect(primaryEmbed).toHaveBeenCalledTimes(1);
  } finally {
    delete process.env.VIBEOPS_VOYAGE_COOLDOWN_MS;
    resetVoyageFallback();
  }
});

test("one lost connection is tried again", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => answer([[0.5]]));
  fetchMock.mockRejectedValueOnce(lost());
  vi.stubGlobal("fetch", fetchMock);
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const { w, localEmbed } = voyageWithLocal();

  const pending = w.embed(["a"]);
  await vi.runAllTimersAsync();
  const [v] = await pending;
  expect([v.length, v[0]]).toEqual([1024, 0.5]);
  expect(w.model).toBe("voyage-3");
  expect(localEmbed).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(timeout.mock.calls).toEqual([[60_000], [60_000]]);
  fetchMock.mock.calls.forEach(([, init], i) => expect(init.signal).toBe(timeout.mock.results[i].value));
});

test("two lost connections start the fallback, and the log names the cause", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw lost(); }));
  const { w } = voyageWithLocal();

  const pending = w.embed(["a"]);
  await vi.runAllTimersAsync();
  const [v] = await pending;
  expect(v).toHaveLength(384);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls[0][0]).toContain("fetch failed (ECONNRESET), falling back");
});

test("callers that wait behind a failed request do not wait for the same failure", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => { throw lost(); }));

  const pending = Promise.all([1, 2, 3].map(() => voyageWithLocal().w.embed(["a"])));
  await vi.runAllTimersAsync();
  const results = await pending;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(results.map(([v]) => v.length)).toEqual([384, 384, 384]);
});

test("a request that is too large goes in halves", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    if (input.length > 100 || input.includes("too long")) return new Response("", { status: 400 });
    return answer(input.map((t) => [Number(t.slice(1))]));
  }));
  const voyage = new VoyageEmbedder("voyage-3", "k");

  const vecs = await voyage.embed(Array.from({ length: 300 }, (_, i) => `t${i}`));
  expect(vecs.map((v) => v[0])).toEqual(Array.from({ length: 300 }, (_, i) => i));

  vi.mocked(fetch).mockClear();
  await expect(voyage.embed(["too long"])).rejects.toThrow("voyage embed failed: 400");
  expect(fetch).toHaveBeenCalledTimes(1);

  const mixed = await voyage.embed(["t7", "too long", "t9"], true);
  expect(mixed.map((v) => [v.length, v[0]])).toEqual([[1024, 7], [0, undefined], [1024, 9]]);
});

test("an answer with too few vectors is an error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => answer([[0.5]])));
  await expect(new VoyageEmbedder("voyage-3", "k").embed(["a", "b"])).rejects.toThrow("voyage returned 1 vectors for 2 texts");
});

test("an empty text is not sent as such", async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => answer([[1], [2], [3]]));
  vi.stubGlobal("fetch", fetchMock);
  await new VoyageEmbedder("voyage-3", "k").embed(["", " \n", "a"]);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).input).toEqual([".", ".", "a"]);
});

test("background work gives up at the first 429", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429 })));
  let message = "";
  void new VoyageEmbedder("voyage-3", "k").embed(["a"], true).catch((e: Error) => { message = e.message; });
  await vi.advanceTimersByTimeAsync(0);
  expect(message).toBe("voyage embed failed: 429");
  expect(fetch).toHaveBeenCalledTimes(1);
});

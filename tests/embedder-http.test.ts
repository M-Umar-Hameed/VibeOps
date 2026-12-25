import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { HttpEmbedder, getEmbedder } from "../src/knowledge/embedder.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function mockEmbeddings(dims: number[][], ok = true, status = 200) {
  const fetchMock = vi.fn(async () => ({
    ok, status,
    json: async () => ({ data: dims.map((embedding) => ({ embedding })) }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

test("posts OpenAI-shaped body to <base>/v1/embeddings and pads to 1024", async () => {
  const fetchMock = mockEmbeddings([new Array(256).fill(0.5), new Array(256).fill(0.25)]);
  const e = new HttpEmbedder("model2vec", 256, "http://127.0.0.1:8081");
  const out = await e.embed(["a", "b"]);

  expect(out).toHaveLength(2);
  expect(out[0]).toHaveLength(1024);                 // padded from 256
  expect(out[0].slice(0, 256).every((x) => x === 0.5)).toBe(true);
  expect(out[0].slice(256).every((x) => x === 0)).toBe(true); // zero padding

  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, any];
  expect(url).toBe("http://127.0.0.1:8081/v1/embeddings");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ model: "model2vec", input: ["a", "b"] });
});

test("strips a trailing slash on the base url", async () => {
  const fetchMock = mockEmbeddings([new Array(256).fill(1)]);
  await new HttpEmbedder("m", 256, "http://127.0.0.1:8081/").embed(["x"]);
  expect((fetchMock.mock.calls[0] as any)[0]).toBe("http://127.0.0.1:8081/v1/embeddings");
});

test("sends a bearer header only when an api key is set", async () => {
  const withKey = mockEmbeddings([new Array(256).fill(1)]);
  await new HttpEmbedder("m", 256, "http://h", "secret").embed(["x"]);
  expect((withKey.mock.calls[0] as any)[1].headers.authorization).toBe("Bearer secret");

  const noKey = mockEmbeddings([new Array(256).fill(1)]);
  await new HttpEmbedder("m", 256, "http://h").embed(["x"]);
  expect((noKey.mock.calls[0] as any)[1].headers.authorization).toBeUndefined();
});

test("throws on a non-ok response", async () => {
  mockEmbeddings([], false, 503);
  await expect(new HttpEmbedder("m", 256, "http://h").embed(["x"])).rejects.toThrow(/http embed failed: 503/);
});

test("throws when the row count does not match the input count", async () => {
  mockEmbeddings([new Array(256).fill(1)]); // 1 row
  await expect(new HttpEmbedder("m", 256, "http://h").embed(["a", "b"])).rejects.toThrow(/returned 1 rows for 2 inputs/);
});

test("constructing without a base url fails fast", () => {
  expect(() => new HttpEmbedder("m", 256, "")).toThrow(/requires a base url/);
});

test("getEmbedder returns an HttpEmbedder for EMBED_PROVIDER=model2vec", () => {
  const saved = { p: process.env.EMBED_PROVIDER, u: process.env.EMBED_HTTP_URL, d: process.env.EMBED_DIM };
  process.env.EMBED_PROVIDER = "model2vec";
  process.env.EMBED_HTTP_URL = "http://127.0.0.1:8081";
  process.env.EMBED_DIM = "256";
  try {
    const e = getEmbedder();
    expect(e).toBeInstanceOf(HttpEmbedder);
    expect(e.dim).toBe(256);
  } finally {
    for (const [k, v] of [["EMBED_PROVIDER", saved.p], ["EMBED_HTTP_URL", saved.u], ["EMBED_DIM", saved.d]] as const) {
      if (v === undefined) delete (process.env as any)[k]; else (process.env as any)[k] = v;
    }
  }
});

test("rejects when server never answers within waitMs", async () => {
  const server = createServer((_req, _res) => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const e = new HttpEmbedder("m", 256, `http://127.0.0.1:${port}`);
    const start = Date.now();
    await expect(e.embed(["x"], "query", 200)).rejects.toThrow("http embed: no answer within 200 ms");
    expect(Date.now() - start).toBeLessThan(2_000);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("sends a long document in slices, each with its own time limit", async () => {
  const sizes: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
    const { input } = JSON.parse(init.body) as { input: string[] };
    sizes.push(input.length);
    return { ok: true, status: 200, json: async () => ({ data: input.map((t) => ({ embedding: [Number(t)] })) }) };
  }));
  const out = await new HttpEmbedder("m", 1, "http://h").embed(Array.from({ length: 33 }, (_, i) => String(i)));
  expect(sizes).toEqual([32, 1]);
  expect(out.map((v) => v[0])).toEqual(Array.from({ length: 33 }, (_, i) => i));
});

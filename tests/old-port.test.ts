import { afterEach, expect, test, vi } from "vitest";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { listenOldPort } from "../src/api/old-port.js";

const open: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function freePort(): Promise<number> {
  const s = createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}
const fetchFn = () => new Response("same app");

test("on the default port a second listener answers on the old one", async () => {
  const current = await freePort();
  const old = await freePort();
  const server = listenOldPort(fetchFn, current, current, old) as Server;
  open.push(server);
  await once(server, "listening");
  expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  expect(await (await fetch(`http://127.0.0.1:${old}/`)).text()).toBe("same app");
});

test("another port gets no second listener", async () => {
  const current = await freePort();
  expect(listenOldPort(fetchFn, current + 1, current, await freePort())).toBeUndefined();
});

test("a taken old port gives one log line and nothing else", async () => {
  const taken = createServer().listen(0, "127.0.0.1");
  open.push(taken);
  await once(taken, "listening");
  const old = (taken.address() as AddressInfo).port;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const server = listenOldPort(fetchFn, 1, 1, old) as Server;
  await new Promise((r) => server.once("error", r));
  expect(warn.mock.calls).toEqual([[`port ${old} is used by another program; old connections do not work`]]);
});

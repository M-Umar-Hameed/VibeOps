import React from "react";
import { expect, test, vi, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../settings.js", () => ({ getSettings: async () => ({ baseUrl: "http://x", apiKey: "K K" }) }));

import {
  startEventStream, stopEventStream, setEventSourceImpl,
  useStreamConnected,
} from "./events.js";

class FakeES {
  static last: FakeES | null = null;
  url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: Record<string, (() => void)[]> = {};
  constructor(url: string) { this.url = url; FakeES.last = this; }
  addEventListener(t: string, cb: () => void) { (this.listeners[t] ||= []).push(cb); }
  emit(t: string) { (this.listeners[t] || []).forEach((f) => f()); }
  close() {}
}

afterEach(() => { stopEventStream(); FakeES.last = null; vi.restoreAllMocks(); });

test("opens one EventSource with the key as a query param", async () => {
  setEventSourceImpl(FakeES as any);
  await startEventStream(new QueryClient());
  expect(FakeES.last?.url).toBe("http://x/events?access_token=K%20K");
});

test("run.settled frame invalidates the forge runs, tickets and sandbox keys", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  FakeES.last!.onopen?.();
  FakeES.last!.emit("run.settled");
  const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as any).queryKey));
  expect(keys).toContain(JSON.stringify(["forge", "runs"]));
  expect(keys).toContain(JSON.stringify(["forge", "tickets"]));
  expect(keys).toContain(JSON.stringify(["forge", "sandbox"]));
  expect(keys).toContain(JSON.stringify(["tickets"]));
});

test("onopen/onerror drive the connection flag", async () => {
  setEventSourceImpl(FakeES as any);
  await startEventStream(new QueryClient());
  function Probe() { return React.createElement("span", null, useStreamConnected() ? "on" : "off"); }
  render(React.createElement(Probe));
  expect(screen.getByText("off")).toBeInTheDocument();
  act(() => { FakeES.last!.onopen?.(); });
  expect(screen.getByText("on")).toBeInTheDocument();
  act(() => { FakeES.last!.onerror?.(); });
  expect(screen.getByText("off")).toBeInTheDocument();
});

test("jobs are invalidated on stream open and on every event type", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  const jobCalls = () => spy.mock.calls.filter((c) => JSON.stringify((c[0] as any).queryKey) === JSON.stringify(["jobs"])).length;
  FakeES.last!.onopen?.();
  expect(jobCalls()).toBe(1);
  for (const t of ["run.stage", "run.settled", "ticket.changed"]) FakeES.last!.emit(t);
  expect(jobCalls()).toBe(4);
});

test("ticket.changed and stream (re)open refresh the open ticket detail and board", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  const keys = () => spy.mock.calls.map((c) => JSON.stringify((c[0] as any).queryKey));
  FakeES.last!.onopen?.();
  expect(keys()).toEqual(expect.arrayContaining([JSON.stringify(["tickets"]), JSON.stringify(["ticket"])]));
  spy.mockClear();
  FakeES.last!.emit("ticket.changed");
  expect(keys()).toEqual(expect.arrayContaining([JSON.stringify(["ticket"]), JSON.stringify(["history"]), JSON.stringify(["tickets"])]));
});

test("ticket.changed refreshes open ticket comments", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  FakeES.last!.emit("ticket.changed");
  const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as any).queryKey));
  expect(keys).toContain(JSON.stringify(["comments"]));
});

test("stream (re)open refreshes the local engine state", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  FakeES.last!.onopen?.();
  const keys = spy.mock.calls.map((c) => JSON.stringify((c[0] as any).queryKey));
  expect(keys).toContain(JSON.stringify(["local-engine"]));
});

test("chat.changed and stream (re)open refresh the chats", async () => {
  setEventSourceImpl(FakeES as any);
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  await startEventStream(qc);
  const keys = () => spy.mock.calls.map((c) => JSON.stringify((c[0] as any).queryKey));
  const chats = [JSON.stringify(["chat", "session"]), JSON.stringify(["chat", "sessions"]), JSON.stringify(["chat", "copy"])];
  FakeES.last!.onopen?.();
  expect(keys()).toEqual(expect.arrayContaining(chats));
  spy.mockClear();
  FakeES.last!.emit("chat.changed");
  expect(keys()).toEqual(chats);
});

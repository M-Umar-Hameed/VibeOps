import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("agentTab throwing reports the error via /browser/results", async () => {
  const chromeStub = {
    action: {
      onClicked: { addListener: vi.fn() },
    },
    runtime: {
      openOptionsPage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
    },
    debugger: { onDetach: { addListener: vi.fn() }, onEvent: { addListener: vi.fn() } },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    storage: {
      local: {
        get: vi.fn(async () => ({ apiKey: "k", profileId: "p" })),
        set: vi.fn(async () => {}),
      },
      session: {
        get: vi.fn(async () => {
          throw new Error("session boom");
        }),
        set: vi.fn(async () => {}),
      },
    },
  };
  vi.stubGlobal("chrome", chromeStub);

  let resultsPayload: any = null;
  let pollCount = 0;

  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (urlStr.includes("/browser/instances/register")) {
      return {
        ok: true,
        status: 201,
        json: async () => ({ instanceId: "i1" }),
      };
    }
    if (urlStr.includes("/browser/poll")) {
      pollCount++;
      if (pollCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            batchId: "b1",
            steps: [{ verb: "snapshot" }],
          }),
        };
      }
      return new Promise(() => {});
    }
    if (urlStr.includes("/browser/results")) {
      if (init?.body) {
        resultsPayload = JSON.parse(init.body as string);
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
      };
    }
    throw new Error(`Unexpected fetch call to ${urlStr}`);
  }));

  vi.spyOn(console, "error").mockImplementation(() => {});

  await import("../extension/worker.js");

  await vi.waitFor(() => {
    expect(resultsPayload).not.toBeNull();
  });

  expect(resultsPayload).toEqual({
    batchId: "b1",
    result: {
      results: [{ ok: false, error: "Error: session boom" }],
      snapshot: { instanceId: "i1", origin: "", identity: null, nodes: [] },
    },
  });
});

function actStub(execScript: (opts: any) => Promise<any>) {
  return {
    action: { onClicked: { addListener: vi.fn() } },
    runtime: { openOptionsPage: vi.fn(), onMessage: { addListener: vi.fn() }, onInstalled: { addListener: vi.fn() }, getURL: (p: string) => p },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
    storage: {
      local: { get: vi.fn(async () => ({ apiKey: "k", profileId: "p" })), set: vi.fn(async () => {}) },
      session: { get: vi.fn(async () => ({ agentWindowId: 1, agentTabId: 2 })), set: vi.fn(async () => {}) },
    },
    windows: { get: vi.fn(async () => ({ id: 1, state: "normal" })), update: vi.fn(async () => ({})), create: vi.fn() },
    tabs: { get: vi.fn(async () => ({ id: 2, windowId: 1, url: "http://x/" })) },
    debugger: {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => ({})),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn() },
    },
    scripting: { executeScript: execScript },
  };
}

// poll(batch) gives one more batch after the first ones and waits for its answer.
async function runBatches(batches: any[], sendCommand?: (stub: any, method: string, params: any) => void) {
  vi.resetModules();
  const calls: any[] = [];
  const execScript = vi.fn(async (opts: any) => {
    calls.push(opts);
    const timed = opts.args[5] ? { pageMs: { import: 1, execute: 2 } } : {};
    return opts.args[0].length
      ? [{ result: { results: [{ ok: true, cdp: { verb: "click", x: 10, y: 20 } }], snapshot: null, ...timed } }]
      : [{ result: { results: [], snapshot: { origin: "http://x", identity: null, nodes: [] }, ...timed } }];
  });
  const stub: any = actStub(execScript);
  if (sendCommand) stub.debugger.sendCommand = vi.fn(async (_tab: any, method: string, params: any) => { sendCommand(stub, method, params); });
  vi.stubGlobal("chrome", stub);
  const queue = [...batches];
  let more: (r: any) => void = () => {};
  const payloads: any[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/browser/instances/register")) return { ok: true, status: 201, json: async () => ({ instanceId: "i1" }) };
    if (u.includes("/browser/poll")) {
      const b = queue.shift();
      return b ? { ok: true, status: 200, json: async () => b } : new Promise((resolve) => { more = resolve; });
    }
    if (u.includes("/browser/results")) {
      payloads.push(JSON.parse(init!.body as string));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    throw new Error(`Unexpected fetch call to ${u}`);
  }));
  await import("../extension/worker.js");
  await vi.waitFor(() => expect(payloads.length).toBe(batches.length));
  const poll = async (b: any) => {
    const n = payloads.length;
    more({ ok: true, status: 200, json: async () => b });
    await vi.waitFor(() => expect(payloads.length).toBe(n + 1));
    await new Promise((r) => setTimeout(r));
  };
  return { payloads, calls, stub, poll };
}

const clickBatch = (extra: object = {}, batchId = "b1") => ({
  batchId,
  steps: [{ verb: "click", ref: "e1" }],
  grant: "act",
  targetOrigin: "http://x",
  ...extra,
});

test("untimed act batch result is byte-identical and page args unchanged", async () => {
  const { payloads, calls } = await runBatches([clickBatch()]);
  expect(JSON.stringify(payloads[0])).toBe(
    '{"batchId":"b1","result":{"results":[{"ok":true,"path":"cdp"}],"snapshot":{"origin":"http://x","identity":null,"nodes":[],"instanceId":"i1"}}}',
  );
  for (const c of calls) expect(c.args.length).toBe(5);
});

const askOn = (type: string, question: object) => (stub: any, _method: string, params: any) => {
  if (params?.type === type) stub.debugger.onEvent.addListener.mock.calls[0][0]({ tabId: 2 }, "Page.javascriptDialogOpening", { type: "confirm", message: "Delete it?", url: "http://x/list", ...question });
};
const answers = (stub: any) => stub.debugger.sendCommand.mock.calls.filter((c: any[]) => c[1] === "Page.handleJavaScriptDialog").map((c: any[]) => [c[0].tabId, c[2].accept]);
const accepting = (batchId: string) => clickBatch({ steps: [{ verb: "acceptDialogs" }, { verb: "click", ref: "e1" }] }, batchId);

test("a question of the page gets Cancel, or OK after acceptDialogs, and the agent reads its text", async () => {
  const { payloads, stub } = await runBatches([clickBatch(), accepting("b2"), clickBatch({}, "b3")], askOn("mouseReleased", {}));
  expect(payloads.map((p) => p.result.asked)).toEqual(["Cancel", "OK", "Cancel"].map((a) => [`confirm "Delete it?", answered with ${a}`]));
  expect(payloads.map((p) => p.result.results.at(-1))).toEqual([1, 2, 3].map(() => ({ ok: true, path: "cdp" })));
  expect(answers(stub)).toEqual([[2, false], [2, true], [2, false]]);
});

test("acceptDialogs does not answer OK for another site", async () => {
  const { payloads } = await runBatches([accepting("b1")], askOn("mouseReleased", { url: "http://bank/" }));
  expect(payloads[0].result.asked).toEqual(['confirm "Delete it?", answered with Cancel']);
});

test("a question after the batch waits for the owner, the next batch answers it first", async () => {
  const batches = [clickBatch()];
  const { payloads, stub, poll } = await runBatches(batches);
  await new Promise((r) => setTimeout(r)); // the batch is over
  const ask = stub.debugger.onEvent.addListener.mock.calls[0][0];
  const late = { type: "beforeunload", message: "", url: "http://x/" };
  ask({ tabId: 2 }, "Page.javascriptDialogOpening", late);
  expect(answers(stub)).toEqual([]);
  ask({ tabId: 2 }, "Page.javascriptDialogClosed", {}); // the owner has answered
  await poll(clickBatch({}, "b2"));
  expect(answers(stub)).toEqual([]);
  ask({ tabId: 2 }, "Page.javascriptDialogOpening", late);
  await poll(clickBatch({}, "b3"));
  expect(answers(stub)).toEqual([[2, false]]);
  expect(payloads.map((p) => p.result.asked)).toEqual([undefined, undefined, ["leave the page and lose unsaved text?, answered with Cancel"]]);
});

test("timed act batch adds timings only", async () => {
  const { payloads } = await runBatches([clickBatch({ timings: true })]);
  const { results, snapshot, timings } = payloads[0].result;
  expect(results).toEqual([{ ok: true, path: "cdp" }]);
  expect(snapshot).toEqual({ origin: "http://x", identity: null, nodes: [], instanceId: "i1" });
  for (const k of [
    "agentTab", "window.get", "lease", "executeScript", "page.import", "page.execute", "dispatchCdp",
    "cdp.Input.dispatchMouseEvent.mouseMoved", "cdp.Input.dispatchMouseEvent.mousePressed", "cdp.Input.dispatchMouseEvent.mouseReleased",
    "snapshotScript", "snapshotPage.import", "snapshotPage.execute", "total",
  ]) {
    expect(typeof timings[k]).toBe("number");
    expect(timings[k]).toBeGreaterThanOrEqual(0);
  }
  expect(JSON.stringify(payloads[0])).not.toContain("pageMs");
  expect(timings).not.toHaveProperty("prev");
});

// Stateful tab stub: tabs [{id, windowId, active, status}], session storage kept in an object.
async function runTabBatches(tabs: any[], session: any, batches: any[], fake = false, more: any = {}) {
  vi.resetModules();
  const execIds: number[] = [];
  const execScript = vi.fn(async (opts: any) => {
    execIds.push(opts.target.tabId);
    return [{ result: { results: [], snapshot: { origin: "http://x", identity: null, nodes: [] } } }];
  });
  const stub: any = actStub(execScript);
  stub.storage.session.get = vi.fn(async () => ({ ...session }));
  stub.storage.session.set = vi.fn(async (o: any) => { Object.assign(session, o); });
  stub.tabs = {
    get: vi.fn(async (id: number) => { const t = tabs.find((x) => x.id === id); if (!t) throw new Error("gone"); return t; }),
    query: vi.fn(async ({ windowId, active }: any) => tabs.filter((t) => t.windowId === windowId && (active === undefined || t.active === active))),
    create: vi.fn(async ({ windowId, url }: any) => { const t = { id: 99, windowId, url, active: true, status: "loading" }; tabs.push(t); return t; }),
    remove: vi.fn(async (id: number) => { tabs.splice(tabs.findIndex((t) => t.id === id), 1); }),
    update: vi.fn(async () => ({})),
    onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    ...more,
  };
  vi.stubGlobal("chrome", stub);
  const queue = [...batches];
  const payloads: any[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/browser/instances/register")) return { ok: true, status: 201, json: async () => ({ instanceId: "i1" }) };
    if (u.includes("/browser/poll")) {
      const b = queue.shift();
      return b ? { ok: true, status: 200, json: async () => b } : new Promise(() => {});
    }
    if (u.includes("/browser/results")) { payloads.push(JSON.parse(init!.body as string)); return { ok: true, status: 200, json: async () => ({}) }; }
    throw new Error(`Unexpected fetch call to ${u}`);
  }));
  await import("../extension/worker.js");
  await vi.waitFor(() => expect(payloads.length).toBe(batches.length), { timeout: fake ? 60000 : 1000 });
  return { payloads, execIds, stub };
}

const tabBatch = (steps: any[], batchId = "t1") => ({ batchId, steps, grant: "act", targetOrigin: "http://x" });

test("newTab that never finishes loading still becomes the agent tab", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const tabs = [{ id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" }];
    const session: any = { agentWindowId: 1, agentTabId: 2 };
    const { payloads, execIds } = await runTabBatches(tabs, session, [
      tabBatch([{ verb: "newTab", url: "http://x/slow" }], "n1"),
      tabBatch([{ verb: "snapshot" }], "n2"),
    ], true);
    expect(payloads[0].result.results[0]).toMatchObject({
      ok: false,
      code: "navigation_timeout",
      error: "the new tab is still loading - it is open and selected, wait for a text on it or take a snapshot",
    });
    expect(session.agentTabId).toBe(99);
    expect(execIds.at(-1)).toBe(99);
  } finally {
    vi.useRealTimers();
  }
});

test("closeTab removes the tab and the agent goes on in the active tab", async () => {
  const tabs = [
    { id: 2, windowId: 1, active: false, url: "http://x/", status: "complete" },
    { id: 3, windowId: 1, active: true, url: "http://x/b", status: "complete" },
  ];
  const session: any = { agentWindowId: 1, agentTabId: 2 };
  const { payloads, execIds, stub } = await runTabBatches(tabs, session, [
    tabBatch([{ verb: "closeTab", tabId: 2 }], "c1"),
    tabBatch([{ verb: "snapshot" }], "c2"),
  ]);
  expect(payloads[0].result.results[0]).toEqual({ ok: true });
  expect(stub.tabs.remove).toHaveBeenCalledWith(2);
  expect(session.agentTabId).toBe(3);
  expect(execIds.at(-1)).toBe(3);
});

test("closeTab answers the question because of unsaved text", async () => {
  const tabs = [
    { id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" },
    { id: 3, windowId: 1, active: false, url: "http://x/form", status: "complete" },
  ];
  let stub: any;
  const remove = vi.fn(async () => {
    stub = (globalThis as any).chrome;
    expect(stub.debugger.attach).toHaveBeenCalledWith({ tabId: 3 }, "1.3");
    stub.debugger.onEvent.addListener.mock.calls[0][0]({ tabId: 3 }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: "http://x/form" });
  });
  const { payloads } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [tabBatch([{ verb: "acceptDialogs" }, { verb: "closeTab", tabId: 3 }])], false, { remove });
  expect(payloads[0].result.asked).toEqual(["leave the page and lose unsaved text?, answered with OK"]);
  expect(answers(stub)).toEqual([[3, true]]);
});

test("closeTab needs the permission for the site of the tab", async () => {
  const tabs = [
    { id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" },
    { id: 3, windowId: 1, active: false, url: "http://bank/", status: "complete" },
  ];
  const { payloads, stub } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [
    { batchId: "n", steps: [{ verb: "closeTab", tabId: 3 }] },
    tabBatch([{ verb: "closeTab", tabId: 3 }], "o"),
  ]);
  expect(payloads.map((p) => p.result.results[0].code)).toEqual(["no_grant", "origin_mismatch"]);
  expect(stub.tabs.remove).not.toHaveBeenCalled();
});

test("a page that asks the owner before it closes does not stop the link", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const tabs = [
      { id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" },
      { id: 3, windowId: 1, active: false, url: "http://x/form", status: "complete" },
    ];
    const { payloads } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [
      tabBatch([{ verb: "closeTab", tabId: 3 }], "h1"),
      tabBatch([{ verb: "snapshot" }], "h2"),
    ], true, { remove: vi.fn(() => new Promise(() => {})) });
    expect(payloads[0].result.results[0].error).toContain("the tab is still open");
    expect(payloads[1].batchId).toBe("h2");
  } finally {
    vi.useRealTimers();
  }
});

test("a new tab that turns into a download leaves the agent in its window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const tabs = [{ id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" }];
    const session: any = { agentWindowId: 1, agentTabId: 2 };
    const { payloads, execIds, stub } = await runTabBatches(tabs, session, [
      tabBatch([{ verb: "newTab", url: "http://x/export.csv" }], "d1"),
      tabBatch([{ verb: "snapshot" }], "d2"),
    ], true, { create: vi.fn(async () => ({ id: 99, windowId: 1 })) });
    expect(payloads[0].result.results[0].error).toContain("probably a download");
    expect(execIds.at(-1)).toBe(2);
    expect(session.agentTabId).toBe(2);
    expect(stub.windows.create).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("acceptDialogs needs a permission", async () => {
  const tabs = [{ id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" }];
  const { payloads } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [{ batchId: "a", steps: [{ verb: "acceptDialogs" }] }]);
  expect(payloads[0].result.results[0]).toMatchObject({ ok: false, code: "no_grant" });
});

test("closeTab refuses a tab of another window", async () => {
  const tabs = [
    { id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" },
    { id: 5, windowId: 7, active: true, url: "http://y/", status: "complete" },
  ];
  const { payloads, stub } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [tabBatch([{ verb: "closeTab", tabId: 5 }])]);
  expect(payloads[0].result.results[0]).toMatchObject({ ok: false, error: "that tab is not in the VibeOps window" });
  expect(stub.tabs.remove).not.toHaveBeenCalled();
});

test("closeTab refuses the last tab of the window", async () => {
  const tabs = [{ id: 2, windowId: 1, active: true, url: "http://x/", status: "complete" }];
  const { payloads, stub } = await runTabBatches(tabs, { agentWindowId: 1, agentTabId: 2 }, [tabBatch([{ verb: "closeTab", tabId: 2 }])]);
  expect(payloads[0].result.results[0]).toMatchObject({ ok: false, error: "the last tab of the VibeOps window stays open" });
  expect(stub.tabs.remove).not.toHaveBeenCalled();
});

test("next timed batch carries prev", async () => {
  const { payloads } = await runBatches([clickBatch({ timings: true }), clickBatch({ timings: true }, "b2")]);
  expect(typeof payloads[1].result.timings.prev.submit).toBe("number");
  expect(payloads[1].result.timings.prev["window.minimize"]).toBe(0);
});

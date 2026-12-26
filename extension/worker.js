// Service worker — MV3 background script
// Long-poll loop against local server. Not unit-tested (thin); everything it calls is tested.

// Static: MV3 service workers forbid dynamic import(), so a lazy import here
// throws before the batch is ever reported and the server sees a 504.
import { splitSegments } from "./segments.js";
import { dispatchCdp, usesCdp } from "./cdp.js";
import { withPaintableWindow, needsDebugger, keepPageLive, captureScreenshotVia, wantsPaint, createDebuggerLease } from "./window.js";
import { createPhaseTimer } from "./timings.js";

const API_BASE = "http://127.0.0.1:41787";

// No popup: the toolbar button opens settings (API key entry).
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

let instanceId = null;
// True while a poll loop is running in THIS worker instance. Chrome resets it
// by killing the worker; the alarm then finds it false and starts a fresh loop.
// Guards against the alarm stacking a second loop onto a live one, which would
// double-collect batches.
let polling = false;
// In-flight long-poll, so a relink can cut the 25s hold instead of waiting it out.
let pollAbort = null;
let backoff = 1000;
const MAX_BACKOFF = 30000;

function resetBackoff() {
  backoff = 1000;
}

function nextBackoff() {
  backoff = Math.min(MAX_BACKOFF, backoff * 2);
  return backoff;
}

async function getApiKey() {
  const { apiKey } = await chrome.storage.local.get("apiKey");
  return apiKey || null;
}

async function getProfileId() {
  let { profileId } = await chrome.storage.local.get("profileId");
  if (!profileId) {
    profileId = crypto.randomUUID();
    await chrome.storage.local.set({ profileId });
  }
  return profileId;
}

async function register() {
  const apiKey = await getApiKey();
  if (!apiKey) {
    console.log("[worker] No API key configured");
    return null;
  }

  const profileId = await getProfileId();

  try {
    const res = await fetch(`${API_BASE}/browser/instances/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        browserChannel: "chrome",
        profileId,
        profileLabel: "Default",
        version: chrome.runtime.getManifest?.().version,
      }),
    });

    if (!res.ok) {
      console.error("[worker] Registration failed:", res.status);
      return null;
    }

    const data = await res.json();
    instanceId = data.instanceId;
    await chrome.storage.local.set({ instanceId });
    console.log("[worker] Registered:", instanceId);
    return instanceId;
  } catch (err) {
    console.error("[worker] Registration error:", err);
    return null;
  }
}

async function poll() {
  if (!instanceId) {
    const id = await register();
    if (!id) {
      setTimeout(poll, nextBackoff());
      return;
    }
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    setTimeout(poll, nextBackoff());
    return;
  }

  try {
    const ctl = new AbortController();
    pollAbort = ctl;
    const res = await fetch(`${API_BASE}/browser/poll?instanceId=${instanceId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: ctl.signal,
    });

    if (res.status === 204) {
      // No batch, reconnect immediately
      resetBackoff();
      poll();
      return;
    }

    if (res.status === 404) {
      // Instance expired, re-register
      instanceId = null;
      poll();
      return;
    }

    if (!res.ok) {
      console.error("[worker] Poll error:", res.status);
      setTimeout(poll, nextBackoff());
      return;
    }

    resetBackoff();
    const batch = await res.json();
    await executeBatch(batch);
    poll();
  } catch (err) {
    // A dropped long-poll (server restart, laptop sleep) is routine: back off
    // and reconnect. An aborted poll is the relink path, not a failure.
    if (err && err.name === "AbortError") { poll(); return; }
    const wait = nextBackoff();
    console.warn(`[worker] VibeOps server unreachable (${err && err.message ? err.message : err}); retrying in ${wait / 1000}s`);
    setTimeout(poll, wait);
  }
}


// Every batch runs in a dedicated VibeOps window, never the owner's own tabs
// (own window would hijack whatever the owner is looking at, and can't run on
// new-tab/chrome:// pages). chrome.storage.session survives worker restarts
// and is cleared with the browser - correct lifetime for "this run's window".
// If the window or its recorded tab is gone (owner closed it), a fresh one is
// created; runTabStep updates the recorded tab as newTab/switchTab change it.
async function agentTab() {
  const { agentWindowId, agentTabId } = await chrome.storage.session.get(["agentWindowId", "agentTabId"]);
  if (agentWindowId != null && agentTabId != null) {
    try {
      await chrome.windows.get(agentWindowId);
      const tab = await chrome.tabs.get(agentTabId).catch(() => null);
      if (tab?.windowId === agentWindowId) return tab;
      // Only the tab is gone (closed, or its address was a download): the other pages of the window stay in reach.
      const [active] = await chrome.tabs.query({ windowId: agentWindowId, active: true });
      if (active) {
        await chrome.storage.session.set({ agentTabId: active.id });
        return active;
      }
    } catch {
      // window gone; fall through to create a fresh one
    }
  }
  const win = await chrome.windows.create({ url: "about:blank", focused: false, type: "normal" });
  const tabs = win.tabs && win.tabs.length ? win.tabs : await chrome.tabs.query({ windowId: win.id });
  const tab = tabs[0];
  await chrome.storage.session.set({ agentWindowId: win.id, agentTabId: tab.id });
  return tab;
}

async function attachDebugger(tabId) { try { await chrome.debugger.attach({ tabId }, "1.3"); return true; } catch { return false; } }
async function detachDebugger(tabId) { if (questions.waiting) await answerQuestion(questions.waiting); try { await chrome.debugger.detach({ tabId }); } catch { /* already detached */ } }

const dbgLease = createDebuggerLease({
  attach: attachDebugger,
  detach: detachDebugger,
  keepLive: (tabId) => keepPageLive((m, p) => chrome.debugger.sendCommand({ tabId }, m, p)),
});
// Banner cancelled, tab closed, or DevTools took over: forget it so the next batch re-attaches.
chrome.debugger.onDetach.addListener((source) => { questions.waiting = null; dbgLease.dropped(source.tabId); });

// A question of the page (confirm, prompt, alert, unsaved text) stops every script in the tab until it is answered.
// During a batch it gets Cancel at once, after an acceptDialogs step OK, but only for the site of the permission.
// One that opens later waits for the owner, until the next batch begins or the debugger leaves the tab.
// The agent gets the text with its next answer, beside the results: it is text of the page.
const questions = { batch: false, okFor: null, waiting: null, asked: [] };

async function answerQuestion({ source, params }) {
  questions.waiting = null;
  let site = null;
  try { site = new URL(params.url).origin; } catch { /* a page without an address */ }
  const accept = params.type === "alert" || (site !== null && site === questions.okFor);
  const text = params.type === "beforeunload" ? "leave the page and lose unsaved text?" : `${params.type} ${JSON.stringify(params.message.slice(0, 300))}`;
  questions.asked.push(`${text}, answered with ${accept ? "OK" : "Cancel"}`);
  try { await chrome.debugger.sendCommand(source, "Page.handleJavaScriptDialog", { accept, promptText: params.defaultPrompt }); } catch { /* the owner was faster */ }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Page.javascriptDialogClosed") questions.waiting = null;
  if (method !== "Page.javascriptDialogOpening") return;
  if (questions.batch) void answerQuestion({ source, params });
  else questions.waiting = { source, params };
});

const takeAsked = () => (questions.asked.length ? { asked: questions.asked.splice(0) } : {});

// Injected via chrome.scripting.executeScript (serialized by toString): must not reference module scope.
async function runInPage(steps, grant, targetOrigin, trusted, resume, timed) {
  const t0 = performance.now();
  // Another number range in every document: a ref from before a reload is unknown instead of another element.
  globalThis.__vibeopsRefStart ??= (100 + Math.floor(Math.random() * 900)) * 1000;
  const { executeSteps } = await import(chrome.runtime.getURL("execute.js"));
  const t1 = performance.now();
  const out = await executeSteps(document, steps, grant, targetOrigin, { trusted, refMap: resume ? globalThis.__vibeopsRefs : undefined });
  globalThis.__vibeopsRefs = out.refMap; // Map of Elements is not structured-cloneable
  delete out.refMap;
  if (timed) out.pageMs = { import: t1 - t0, execute: performance.now() - t1 };
  return out;
}

// Submit + re-minimize of the previous timed batch; both land after its result is sent.
let prevTail = null;

// Tab verbs (tabs/newTab/switchTab) need chrome.tabs, so the batch is split
// into segments: page segments inject into the agent tab, tab verbs run here
// in between. Results go back in original order and the batch stops at the
// first failure, same as execute.js does within a page.
async function executeBatch(batch) {
  const results = new Array(batch.steps.length);
  let snapshot = { instanceId, origin: "", identity: null, nodes: [] };
  const timer = createPhaseTimer(batch.timings === true);
  const prev = prevTail;
  prevTail = null;
  const t0 = performance.now();
  const pageArgs = (a) => (timer.on ? [...a, true] : a); // untimed args stay byte-identical
  const pageTime = (prefix, result) => {
    if (!result?.pageMs) return;
    timer.add(`${prefix}.import`, result.pageMs.import);
    timer.add(`${prefix}.execute`, result.pageMs.execute);
    delete result.pageMs;
  };
  const windows = timer.on
    ? {
        get: (id) => timer.time("window.get", () => chrome.windows.get(id)),
        update: (id, p) => timer.time(p.state === "minimized" ? "window.minimize" : "window.restore", () => chrome.windows.update(id, p)),
      }
    : chrome.windows;
  let first;
  try {
    first = await timer.time("agentTab", agentTab);
  } catch (err) {
    console.error("[worker] agentTab error:", err);
    await submitResult(batch.batchId, {
      results: [{ ok: false, error: String(err) }],
      snapshot: { instanceId, origin: "", identity: null, nodes: [] },
    });
    return;
  }
  await withPaintableWindow(windows, first.windowId, wantsPaint(batch), async () => {
    try {
      let failed = false;
      questions.batch = true;
      if (questions.waiting) await answerQuestion(questions.waiting);
      for (const seg of splitSegments(batch.steps)) {
        if (failed) break;
        const tab = await timer.time("agentTab", agentTab);
        if (seg.kind === "tab") {
          const r = await runTabStep(seg.step, batch.grant ?? null, batch.targetOrigin ?? null, tab.windowId);
          results[seg.start] = r;
          if (!r.ok) failed = true;
          continue;
        }
        // about:blank (the freshly created window) cannot run injected scripts
        // either, so a never-navigated agent window fails a page segment here
        // rather than crashing into executeScript on an unscriptable page.
        if (!tab.url || tab.url.startsWith("chrome://") || tab.url.startsWith("about:")) {
          results[seg.start] = { ok: false, error: "the agent window has no page yet - navigate to a URL first", code: "no_page" };
          failed = true;
          break;
        }
        const tabId = tab.id;
        if (needsDebugger(batch.grant, seg.steps)) await timer.time("lease", () => dbgLease.acquire(tabId));
        const attached = dbgLease.holds(tabId);
        const trusted = batch.grant === "act" && attached;
        let i = 0, resume = false, segSnap = null;
        while (i < seg.steps.length) {
          const [{ result } = {}] = await timer.time("executeScript", () => chrome.scripting.executeScript({
            target: { tabId },
            func: runInPage,
            args: pageArgs([seg.steps.slice(i), batch.grant ?? null, batch.targetOrigin ?? null, trusted, resume]),
          }));
          pageTime("page", result);
          if (!result) {
            results[seg.start + i] = { ok: false, error: "the page navigated away before the remaining steps could run - take a fresh snapshot and retry them", code: "page_navigated" };
            failed = true;
            break;
          }
          for (let j = 0; j < result.results.length; j++) {
            const step = seg.steps[i + j];
            let r = step?.verb === "screenshot"
              ? await timer.time("screenshot", () => captureScreenshotVia({ cdpReady: attached, send: (m, p) => chrome.debugger.sendCommand({ tabId }, m, p), captureVisibleTab: () => chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }) }))
              : result.results[j];
            if (r === undefined) break;
            if (r.cdp) {
              try {
                await timer.time("dispatchCdp", () => dispatchCdp(
                  (method, params) => timer.time(`cdp.${method}${params?.type ? "." + params.type : ""}`, () => chrome.debugger.sendCommand({ tabId }, method, params)),
                  r.cdp,
                ));
                r = { ok: true, ...(r.on !== undefined ? { on: r.on } : {}), path: "cdp" };
              } catch (err) {
                r = { ok: false, error: `trusted input failed: ${String(err)}`, code: "cdp_failed", path: "cdp" };
              }
            } else if (r.ok && usesCdp(step)) {
              r = { ...r, path: "synthetic" };
            }
            results[seg.start + i + j] = r;
            if (!r.ok) failed = true;
          }
          i += result.results.length;
          segSnap = result.snapshot;
          if (failed || segSnap) break; // executeSteps ran to its end
          resume = true;
        }
        if (segSnap === null) {
          try {
            const [{ result } = {}] = await timer.time("snapshotScript", () => chrome.scripting.executeScript({
              target: { tabId },
              func: runInPage,
              args: pageArgs([[], batch.grant ?? null, batch.targetOrigin ?? null, trusted, true]),
            }));
            pageTime("snapshotPage", result);
            if (result?.snapshot) segSnap = result.snapshot;
          } catch {
            // Keep previous snapshot
          }
        }
        snapshot = segSnap ?? snapshot;
      }
      snapshot.instanceId = instanceId;
      const payload = { results: results.filter((r) => r !== undefined), snapshot, ...takeAsked() };
      if (timer.on) payload.timings = { ...timer.result(), total: Math.round((performance.now() - t0) * 10) / 10, ...(prev ? { prev } : {}) };
      await timer.time("submit", () => submitResult(batch.batchId, payload));
    } catch (err) {
      console.error("[worker] Execute error:", err);
      await submitResult(batch.batchId, {
        results: [{ ok: false, error: String(err) }],
        snapshot: { instanceId, origin: "", identity: null, nodes: [] },
        ...takeAsked(),
      });
    } finally {
      questions.batch = false;
      questions.okFor = null;
      dbgLease.release();
    }
  });
  if (timer.on) {
    const late = timer.result();
    prevTail = { submit: late.submit ?? 0, "window.minimize": late["window.minimize"] ?? 0 };
  }
}

const NEW_TAB_LOAD_MS = 15000;
const TAB_LOOK_MS = 250;
const CLOSE_TAB_MS = 3000;

// Resolves when the tab reports status complete, or after the cap; a slow page
// is reported, not silently skipped into a half-loaded snapshot.
function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(onUpdated); clearTimeout(t); clearInterval(look); resolve(ok); };
    const onUpdated = (id, info) => { if (id === tabId && info.status === "complete") finish(true); };
    const t = setTimeout(() => finish(false), NEW_TAB_LOAD_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    // The event is missed at times, and a tab can stay "loading" although its page is ready: the page itself counts too.
    const ask = () => {
      chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete") finish(true); }).catch(() => finish(false));
      chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: () => document.readyState === "complete" && location.href !== "about:blank" })
        .then(([r] = []) => { if (r?.result === true) finish(true); }).catch(() => {});
    };
    const look = setInterval(ask, TAB_LOOK_MS);
    ask();
  });
}

async function runTabStep(step, grant, targetOrigin, windowId) {
  if (step.verb === "tabs") {
    const tabs = await chrome.tabs.query({ windowId });
    return { ok: true, value: JSON.stringify(tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }))) };
  }
  if (step.verb === "acceptDialogs") {
    if (grant !== "act") return { ok: false, error: "no act grant", code: "no_grant" };
    questions.okFor = targetOrigin;
    return { ok: true };
  }
  if (step.verb === "switchTab") {
    let tab;
    try {
      tab = await chrome.tabs.get(step.tabId);
    } catch (err) {
      return { ok: false, error: `no tab ${step.tabId}: ${String(err)}` };
    }
    if (tab.windowId !== windowId) return { ok: false, error: "that tab is not in the VibeOps window" };
    await chrome.tabs.update(step.tabId, { active: true });
    await chrome.storage.session.set({ agentTabId: step.tabId });
    return { ok: true };
  }
  if (step.verb === "newTab") {
    // Mirrors navigate: mutating, and the grant must cover the DESTINATION origin.
    let dest = null;
    try { dest = new URL(step.url).origin; } catch { dest = null; }
    if (grant !== "act") return { ok: false, error: `no act grant for ${dest ?? step.url}`, code: "no_grant" };
    if (dest !== targetOrigin) return { ok: false, error: `origin mismatch: newTab ${dest} != granted ${targetOrigin}`, code: "origin_mismatch" };
    const tab = await chrome.tabs.create({ windowId, url: step.url, active: true });
    await chrome.storage.session.set({ agentTabId: tab.id });
    void dbgLease.acquire(tab.id); // not awaited: a page can ask while it loads, and that stops everything else
    const loaded = await waitForTabLoad(tab.id);
    if (!loaded) {
      return await chrome.tabs.get(tab.id).then(() => true, () => false)
        ? { ok: false, error: "the new tab is still loading - it is open and selected, wait for a text on it or take a snapshot", code: "navigation_timeout" }
        : { ok: false, error: "the new tab closed itself, its address is probably a download - the page before is still open" };
    }
    return { ok: true, value: String(tab.id) };
  }
  if (step.verb === "closeTab") {
    let tab;
    try {
      tab = await chrome.tabs.get(step.tabId);
    } catch (err) {
      return { ok: false, error: `no tab ${step.tabId}: ${String(err)}` };
    }
    if (tab.windowId !== windowId) return { ok: false, error: "that tab is not in the VibeOps window" };
    const site = /^https?:/.test(tab.url ?? "") ? new URL(tab.url).origin : null; // an empty tab has no site
    if (grant !== "act") return { ok: false, error: `no act grant for ${site ?? tab.url}`, code: "no_grant" };
    if (site && site !== targetOrigin) return { ok: false, error: `origin mismatch: closeTab ${site} != granted ${targetOrigin}`, code: "origin_mismatch" };
    if ((await chrome.tabs.query({ windowId })).length <= 1) return { ok: false, error: "the last tab of the VibeOps window stays open" };
    // Chrome asks first when the page has unsaved text, and answers only when the tab is gone.
    const closed = await Promise.race([
      dbgLease.acquire(step.tabId).then(() => chrome.tabs.remove(step.tabId)).then(() => true, () => false),
      new Promise((resolve) => setTimeout(resolve, CLOSE_TAB_MS, false)),
    ]);
    if (!closed) return { ok: false, error: "the tab is still open - the page may ask because of unsaved text; to close it anyway put acceptDialogs before closeTab" };
    const { agentTabId } = await chrome.storage.session.get("agentTabId");
    if (agentTabId === step.tabId) {
      const remaining = await chrome.tabs.query({ windowId });
      const next = remaining.find((t) => t.active) ?? remaining[0];
      if (next) await chrome.storage.session.set({ agentTabId: next.id });
    }
    return { ok: true };
  }
  return { ok: false, error: `unknown tab verb: ${step.verb}`, code: "unsupported_verb" };
}

async function submitResult(batchId, result) {
  const apiKey = await getApiKey();
  if (!apiKey) return;

  try {
    await fetch(`${API_BASE}/browser/results`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ batchId, result }),
    });
  } catch (err) {
    console.error("[worker] Submit result error:", err);
  }
}

function startPolling() {
  if (polling) return;
  polling = true;
  poll();
}

// Chrome kills an idle MV3 worker (~30s), which silently ends the poll loop and
// with it the heartbeat the server expects. The alarm is the only wakeup that
// survives worker death: every fire restarts the loop if it is not running.
// 0.5 min is the Chrome 120+ floor; the server TTL (90s) tolerates one missed
// fire. Worst case, a batch enqueued right after the worker dies waits ~30s
// plus alarm jitter for the next wake.
// Options page saves a (possibly new) key and asks us to re-register under it.
// Registration is the WORKER's job - the options page never registers, so the
// server list holds one instance per profile, never a phantom nobody polls.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg !== "relink") return;
  instanceId = null;
  resetBackoff();
  if (pollAbort) pollAbort.abort(); // cut the in-flight poll; its catch reschedules
  startPolling(); // no-op if the loop is alive; starts it if this message woke us
});

chrome.alarms.create("poll-heartbeat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "poll-heartbeat") startPolling();
});

chrome.runtime.onInstalled.addListener(() => {
  console.log("[worker] Installed, starting poll loop");
  startPolling();
});

// Also start on service worker activation (terminated and restarted).
startPolling();

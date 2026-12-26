// Options page script — no chrome globals used in pure functions
// All page-derived and server-derived strings rendered via textContent (never innerHTML)

const API_BASE = "http://127.0.0.1:41787";

const apiKeyInput = document.getElementById("apiKey");
const saveButton = document.getElementById("save");
const readout = document.getElementById("readout");
const stateEl = document.getElementById("state");
const detailEl = document.getElementById("detail");
const errorEl = document.getElementById("errorDetail");

// states: idle | checking | linked | failed
function setReadout(state, label, detail, error) {
  readout.className = "readout" + (state === "idle" ? "" : " " + state);
  stateEl.textContent = label;
  detailEl.textContent = detail || "";
  errorEl.textContent = error || "";
  errorEl.style.display = error ? "block" : "none";
}

async function getProfileId() {
  let { profileId } = await chrome.storage.local.get("profileId");
  if (!profileId) {
    profileId = crypto.randomUUID();
    await chrome.storage.local.set({ profileId });
  }
  return profileId;
}

// Cheap truth-probe: does the server answer this key? Read-only, creates nothing.
async function probe(apiKey) {
  const res = await fetch(`${API_BASE}/browser/instances`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (res.status === 401) throw Object.assign(new Error("401"), { refused: true });
  if (!res.ok) throw new Error(`VibeOps answered ${res.status}`);
  return res.json();
}

const showError = (err) => setReadout("failed", err.refused ? "Key refused" : "Not reachable", "", err.refused
  ? "VibeOps does not know this key. Copy it again in VibeOps: Settings, Local server, Copy key for the extension."
  : `${err instanceof TypeError ? "VibeOps does not answer" : err.message || err}. Is it running?`);

// Linking is the worker's job: we save the key, ask the worker to re-register,
// then watch the server list until OUR profile's instance appears. The options
// page itself never registers - that used to leave a phantom instance nobody
// polled, and batches sent to it timed out (504).
async function waitForOwnInstance(apiKey, timeoutMs) {
  const profileId = await getProfileId();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const instances = await probe(apiKey);
    const mine = instances.find((i) => i.profileId === profileId);
    if (mine) return mine;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 500));
  }
}

saveButton.addEventListener("click", async () => {
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    setReadout("failed", "Not connected", "", "Paste the key first.");
    return;
  }
  saveButton.disabled = true;
  setReadout("checking", "Connecting");
  try {
    await probe(apiKey); // reject a bad key before touching stored state
    await chrome.storage.local.set({ apiKey });
    // Wakes the worker if Chrome killed it; no receiver is not an error here.
    await chrome.runtime.sendMessage("relink").catch(() => {});
    const mine = await waitForOwnInstance(apiKey, 10000);
    if (mine) setReadout("linked", "Connected", mine.instanceId.slice(0, 8));
    else setReadout("failed", "Not connected", "", "VibeOps answers, but this browser did not register within 10 seconds. Reload the extension and try again.");
  } catch (err) {
    showError(err);
  } finally {
    saveButton.disabled = false;
  }
});

// On load: restore the key, then verify against the server. Connected means OUR
// instance is in the server's live list - not merely that the server answers,
// and never remembered local state. A dead session must read as disconnected.
chrome.storage.local.get(["apiKey"]).then(async ({ apiKey }) => {
  if (!apiKey) return;
  apiKeyInput.value = apiKey;
  setReadout("checking", "Checking");
  try {
    const [instances, profileId] = await Promise.all([probe(apiKey), getProfileId()]);
    const mine = instances.find((i) => i.profileId === profileId);
    if (mine) {
      setReadout("linked", "Connected", mine.instanceId.slice(0, 8));
    } else {
      setReadout("failed", "Not connected", "",
        "VibeOps answers, but this browser has no session. The extension connects within about 30 seconds, or press Connect.");
    }
  } catch (err) {
    showError(err);
  }
});

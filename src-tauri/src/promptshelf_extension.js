// PromptShelf integration for ComfyUI.
//
// Two ways a saved workflow arrives here:
//  * Browser / Portable ComfyUI: the app opens
//    /?promptshelf=<userdata file>&promptshelf_name=<name>
//    (plus promptshelf_workflow=<relative workflow path> for UI-format graphs).
//  * ComfyUI Desktop: the app writes promptshelf/_state/request.json in the
//    server's userdata folder and brings the Desktop window forward. The
//    extension polls that file, claims it, and acknowledges completion in
//    promptshelf/_state/ack.json. A small ready marker tells PromptShelf that
//    the current Desktop page already has this version of the extension, so
//    subsequent opens do not need to reload the page.
//
// In both cases the extension waits for ComfyUI's startup to finish, fetches
// the uploaded JSON from userdata, and loads it either as an API prompt or as
// a regular workflow.
import { app } from "/scripts/app.js";

const PARAMS = ["promptshelf", "promptshelf_name", "promptshelf_workflow"];
const STATE_DIR = "promptshelf/_state/";
const READY_FILE = STATE_DIR + "ready.json";
const REQUEST_FILE = STATE_DIR + "request.json";
const ACK_FILE = STATE_DIR + "ack.json";
const POLL_MS = 700;
// Keep in sync with EXTENSION_VERSION in comfyui.rs.
const EXTENSION_VERSION = 2;

function userdataUrl(file) {
  return "/api/userdata/" + encodeURIComponent(file);
}

function isApiWorkflow(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const nodes = Object.values(data);
  if (nodes.length === 0) return false;
  return nodes.every((node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return false;
    const inputs = node.inputs;
    return (
      typeof node.class_type === "string" &&
      !!inputs &&
      typeof inputs === "object" &&
      !Array.isArray(inputs)
    );
  });
}

function isDesktopHost() {
  try {
    if (window.__comfyDesktop2 || window.__comfyDesktop || window.electronAPI) return true;
  } catch {
    // ignore restricted globals
  }
  return /\b(?:Electron|ComfyDesktop)\//i.test(navigator.userAgent || "");
}

function isAppReady() {
  const splash = document.getElementById("splash-loader");
  if (splash && !splash.hidden) return false;
  const overlay = document.querySelector('[data-testid="app-loading-overlay"]');
  if (overlay && overlay.getAttribute("aria-busy") === "true") return false;
  if (!app.canvas || !(app.rootGraph || app.graph)) return false;
  const workspace = app.extensionManager;
  if (!workspace) return true;
  if (workspace.spinner === true) return false;
  const workflows = workspace.workflow;
  if (workflows && (workflows.isBusy === true || workflows.tabsRestored === false)) return false;
  return true;
}

function waitForStartup() {
  return new Promise((resolve) => {
    let tries = 0;
    const check = () => {
      if (isAppReady()) {
        requestAnimationFrame(() => setTimeout(resolve, 120));
        return;
      }
      if (++tries >= 900) {
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

async function loadWorkflow(file, rawName, workflowPath) {
  const response = await fetch(userdataUrl(file), { cache: "no-store" });
  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }
  const data = await response.json();
  const fallbackName = file.split("/").pop().replace(/\.json$/i, "") || "Workflow";
  const name = rawName || fallbackName;

  if (isApiWorkflow(data)) {
    const result = await app.loadApiJson(data, name);
    if (result === false) throw new Error("loadApiJson failed");
    return;
  }

  const workflow = workflowPath || name;
  // On newer frontends open the uploaded copy through the workflow store so
  // the tab is bound to the saved workflow file. Older frontends only have
  // loadGraphData, which still restores the graph with the given name/path.
  const store = app.extensionManager && app.extensionManager.workflow;
  if (
    workflowPath &&
    store &&
    typeof store.getWorkflowByPath === "function" &&
    typeof app.loadGraphData === "function"
  ) {
    try {
      const path = "workflows/" + workflowPath;
      let entry = store.getWorkflowByPath(path);
      if (!entry && typeof store.syncWorkflows === "function") {
        await Promise.resolve(store.syncWorkflows());
        entry = store.getWorkflowByPath(path);
      }
      if (entry) {
        if (!entry.isLoaded && typeof entry.load === "function") {
          await Promise.resolve(entry.load());
        }
        const state = entry.activeState || entry.initialState;
        if (state) {
          const result = await app.loadGraphData(state, true, true, entry);
          if (result !== false) return;
        }
      }
    } catch (error) {
      console.warn("[PromptShelf] Workflow store open failed, using raw graph:", error);
    }
  }

  const result = await app.loadGraphData(data, true, true, workflow);
  if (result === false) throw new Error("loadGraphData failed");
}

async function openFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const file = params.get("promptshelf");
  if (!file) return;

  const fallbackName = file.split("/").pop().replace(/\.json$/i, "") || "Workflow";
  const name = params.get("promptshelf_name") || fallbackName;
  const workflowPath = params.get("promptshelf_workflow") || "";

  // The query is one-shot: drop it before loading so a later page refresh does
  // not replace whatever the user has edited in the meantime.
  PARAMS.forEach((key) => params.delete(key));
  const query = params.toString();
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + (query ? "?" + query : "") + window.location.hash
  );

  await waitForStartup();
  try {
    await loadWorkflow(file, name, workflowPath);
  } catch (error) {
    console.error("[PromptShelf] Failed to open workflow:", error);
  }
}

async function writeReady() {
  try {
    await fetch(userdataUrl(READY_FILE) + "?overwrite=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: EXTENSION_VERSION })
    });
  } catch (error) {
    console.warn("[PromptShelf] Failed to write ready marker:", error);
  }
}

async function writeAck(id, status, error) {
  try {
    const payload = { id, status };
    if (error) payload.error = String(error);
    await fetch(userdataUrl(ACK_FILE) + "?overwrite=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    console.warn("[PromptShelf] Failed to write ack:", error);
  }
}

async function discardRequest() {
  try {
    await fetch(userdataUrl(REQUEST_FILE), { method: "DELETE" });
  } catch {
    // best effort
  }
}

const seenRequests = new Set();

async function pollRequest() {
  let request;
  try {
    const response = await fetch(userdataUrl(REQUEST_FILE) + "?t=" + Date.now(), {
      cache: "no-store"
    });
    if (response.status !== 200) return;
    request = await response.json();
  } catch {
    return;
  }
  if (!request || typeof request.id !== "string" || typeof request.file !== "string") return;
  if (seenRequests.has(request.id)) return;
  if (typeof request.expiresAt === "number" && request.expiresAt < Date.now()) {
    await discardRequest();
    return;
  }

  // Claim the request with an atomic delete: only the tab that removes it
  // owns it, so a browser tab and the Desktop view cannot both load it.
  let claimed = false;
  try {
    const del = await fetch(userdataUrl(REQUEST_FILE), { method: "DELETE" });
    claimed = del.ok;
  } catch {
    return;
  }
  if (!claimed) return;

  seenRequests.add(request.id);
  if (seenRequests.size > 50) {
    const first = seenRequests.values().next().value;
    if (first !== undefined) seenRequests.delete(first);
  }

  await writeAck(request.id, "received");
  try {
    await waitForStartup();
    await loadWorkflow(request.file, request.name || "", request.workflowPath || "");
    await writeAck(request.id, "done");
  } catch (error) {
    console.error("[PromptShelf] Failed to open requested workflow:", error);
    await writeAck(request.id, "error", error && error.message ? error.message : error);
  }
}

function startPolling() {
  let busy = false;
  const schedule = () => setTimeout(tick, POLL_MS);
  const tick = async () => {
    if (!busy) {
      busy = true;
      try {
        await pollRequest();
      } finally {
        busy = false;
      }
    }
    schedule();
  };
  tick();
}

const hasQuery = new URLSearchParams(window.location.search).has("promptshelf");
const desktop = isDesktopHost();

if (hasQuery || desktop) {
  app.registerExtension({
    name: "PromptShelf.OpenWorkflow",
    setup() {
      if (hasQuery) void openFromQuery();
      if (desktop) {
        void writeReady();
        startPolling();
      }
    }
  });
}

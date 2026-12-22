// PromptShelf integration for ComfyUI.
//
// The desktop app opens /?promptshelf=<userdata file>&promptshelf_name=<name>
// (plus promptshelf_workflow=<relative workflow path> for UI-format graphs).
// This tiny extension waits for ComfyUI's startup to finish, fetches the
// uploaded JSON from userdata, and loads it either as an API prompt or as a
// regular workflow. It does nothing unless the promptshelf query param is set.
import { app } from "/scripts/app.js";

const PARAMS = ["promptshelf", "promptshelf_name", "promptshelf_workflow"];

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

function waitForStartup() {
  return new Promise((resolve) => {
    let tries = 0;
    const check = () => {
      const splash = document.getElementById("splash-loader");
      if ((!splash || splash.hidden) && app.canvas && app.rootGraph) {
        requestAnimationFrame(() => setTimeout(resolve, 120));
        return;
      }
      if (++tries >= 600) {
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

async function openFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const file = params.get("promptshelf");
  if (!file) return;

  const fallbackName =
    file.split("/").pop().replace(/\.json$/i, "") || "Workflow";
  const name = params.get("promptshelf_name") || fallbackName;
  const workflowPath = params.get("promptshelf_workflow") || name;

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
    const response = await fetch(
      "/api/userdata/" + encodeURIComponent(file),
      { cache: "no-store" }
    );
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    const data = await response.json();
    if (isApiWorkflow(data)) {
      await app.loadApiJson(data, name);
    } else {
      await app.loadGraphData(data, true, true, workflowPath);
    }
  } catch (error) {
    console.error("[PromptShelf] Failed to open workflow:", error);
  }
}

if (new URLSearchParams(window.location.search).has("promptshelf")) {
  app.registerExtension({
    name: "PromptShelf.OpenWorkflow",
    setup() {
      void openFromQuery();
    }
  });
}

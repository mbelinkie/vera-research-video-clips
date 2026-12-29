import {
  connection,
  showRegistrationLink,
  gateway,
  captureProjects,
  rememberedProject,
  rememberProject,
  enrollmentTab,
  enrollmentCapability,
  pendingEnrollment,
  beginInvitation,
} from "./connect.js";

const status = document.querySelector("#status");

function show(message) {
  status.textContent = message;
}

const project = document.querySelector("#project");
let paired;
let writable = [];
let applicable = [];
let tabState;
let lookupGeneration = 0;
let savedSource;
let sourceLookupPending = false;
function sourceLink(sourceId, projectId) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
  if (!uuid.test(sourceId ?? "") || !uuid.test(projectId)) return;
  const url = new URL("/", paired.origin);
  url.search = new URLSearchParams({ projectId, sourceId });
  return url.href;
}
async function refreshSource() {
  const generation = ++lookupGeneration;
  const projectId = project.value;
  const connectionAtStart = paired;
  savedSource = undefined;
  sourceLookupPending = Boolean(
    projectId && paired && !paired.offline && tabState?.url,
  );
  renderActions();
  if (!projectId || !paired || paired.offline || !tabState?.url) return;
  try {
    const youtube = tabState.kind === "youtube";
    const result = await gateway(
      paired.origin,
      "projects/" +
        encodeURIComponent(projectId) +
        (youtube ? "/youtube-source" : "/capture-source"),
      youtube
        ? { url: tabState.url, reasonScope: "author" }
        : {
            kind: tabState.kind === "pdf" ? "pdf" : "page",
            // The address a save stores, never the page's canonical link.
            url: tabState.url,
          },
      paired.key,
    );
    const current = await connection();
    if (
      generation !== lookupGeneration ||
      projectId !== project.value ||
      paired !== connectionAtStart ||
      current?.origin !== paired.origin ||
      current?.key !== paired.key
    )
      return;
    const href = sourceLink(result?.sourceId, projectId);
    if (href) savedSource = { href, quoteCount: result.quoteCount };
  } catch {
    // The save itself remains available; it reauthorizes and resolves identity.
  } finally {
    if (generation === lookupGeneration && projectId === project.value) {
      sourceLookupPending = false;
      renderActions();
    }
  }
}
function renderActions() {
  for (const button of buttons) {
    button.hidden =
      !project.value ||
      !applicable.includes(button.dataset.kind) ||
      Boolean(
        (sourceLookupPending || savedSource) &&
        ["page", "pdf"].includes(button.dataset.kind),
      );
    if (tabState?.adPlaying && button.dataset.kind === "youtube-moment") {
      button.disabled = true;
      continue;
    }
    button.disabled = button.hidden;
  }
  const open = document.querySelector("#open-source");
  const saved = document.querySelector("#saved-source");
  saved.hidden = !savedSource;
  open.hidden = !savedSource || tabState?.kind === "quote";
  if (savedSource) {
    open.href = savedSource.href;
    const count = savedSource.quoteCount;
    saved.textContent =
      "✓ In this project" +
      (Number.isSafeInteger(count)
        ? " — " + count + (count === 1 ? " quote" : " quotes")
        : "");
  }
}
// The page the menu belongs to, even if another window was last in front.
const windowId = chrome.windows.getCurrent().then(
  (current) => current.id,
  () => undefined,
);
const buttons = [...document.querySelectorAll("button[data-kind]")];
void (async () => {
  try {
    const result = await chrome.runtime.sendMessage({
      type: "vera.capture.toolbar-state",
      windowId: await windowId,
    });
    if (!result?.ok) throw new Error("The current tab could not be read.");
    tabState = result;
    if (result.url)
      document.querySelector("#source-host").textContent = new URL(
        result.url,
      ).hostname;
    document.querySelector("#source-title").textContent = result.title ?? "";
    const selected = document.querySelector("#selected-words");
    selected.textContent =
      result.kind === "quote" ? (result.selection ?? "") : "";
    selected.hidden = !selected.textContent;
    applicable =
      result.kind === "youtube" ? ["youtube-moment", "youtube"] : [result.kind];
    if (result.kind === "restricted" || result.kind === "local-pdf") {
      show(
        result.kind === "restricted"
          ? "Chrome won't let VERA read this page."
          : "Add this file in Research.",
      );
    } else {
      paired = await connection();
      if (!paired) {
        const scope = await pendingEnrollment();
        if (scope) {
          document.querySelector("#enrollment-progress").hidden = false;
          show("Finish setting up your VERA account.");
          return;
        }
        const [active] = await chrome.tabs.query({
          active: true,
          windowId: await windowId,
        });
        const target = enrollmentTab(active?.url);
        if (target && (await enrollmentCapability(target.origin))) {
          const button = document.querySelector("#continue-invitation");
          button.hidden = false;
          button.onclick = async () => {
            button.disabled = true;
            try {
              await beginInvitation(active);
              button.hidden = true;
              document.querySelector("#enrollment-progress").hidden = false;
              show("Continue setting up your account on the VERA tab.");
            } catch (error) {
              show(error.message);
            } finally {
              button.disabled = false;
            }
          };
          show(
            "Continue this invitation on " + new URL(target.origin).host + ".",
          );
          return;
        }
        void showRegistrationLink(document.querySelector("#ask-account"));
        document.querySelector("#connect-link").hidden = false;
        throw new Error(
          "Connect Chrome to VERA. You do this once. It lasts 30 days.",
        );
      }
      const home = document.querySelector("#open-vera");
      home.href = new URL("/", paired.origin).href;
      home.hidden = false;
      writable = await captureProjects(paired, (error) => {
        paired.offline = true;
        if (error.status === 401)
          document.querySelector("#connect-link").hidden = false;
      });
      if (!writable.length) {
        show("You don't have a project to save to yet");
        const { canStartProjects } = await gateway(
          paired.origin,
          "connection-info",
          {},
          paired.key,
        );
        if (canStartProjects === true) {
          const link = document.querySelector("#new-project");
          link.href = new URL("/", paired.origin).href;
          link.hidden = false;
        } else
          show(
            "You don't have a project to save to yet. Ask the person who runs VERA to add you to one.",
          );
      } else {
        project.replaceChildren(new Option("Choose a project", ""));
        for (const entry of writable)
          project.add(new Option(entry.name, entry.id));
        project.value =
          (await rememberedProject(paired, writable)) ||
          (writable.length === 1 ? writable[0].id : "");
        document.querySelector("#project-field").hidden = false;
        show(
          project.value
            ? result.adPlaying
              ? "Moment unavailable while an ad is playing."
              : ""
            : "Choose a project.",
        );
        void refreshSource();
      }
    }
  } catch (error) {
    if (error.status === 401)
      document.querySelector("#connect-link").hidden = false;
    show(
      error instanceof Error
        ? error.message
        : "The current tab could not be read.",
    );
  }
  try {
    const failure = await chrome.runtime.sendMessage({
      type: "vera.capture.status",
    });
    if (failure?.status?.ok === false) {
      document.querySelector("#last-failure").hidden = false;
      document.querySelector("#failure-message").textContent =
        failure.status.message;
      document.querySelector("#retry-capture").hidden = !failure.retryable;
    }
  } catch {
    // An unavailable status must not hide the ordinary capture controls.
  }
  try {
    const commands = await chrome.commands.getAll();
    document.querySelector("#shortcuts").textContent = commands
      .filter((command) => ["log-quote", "save-page"].includes(command.name))
      .map(
        (command) =>
          (command.name === "log-quote" ? "Log quote" : "Save page") +
          ": " +
          (command.shortcut || "Not set"),
      )
      .join(" · ");
  } catch {
    // Do not invent shortcuts when Chrome cannot provide them.
  }
})();

project.onchange = async () => {
  void refreshSource();
  if (paired && writable.some((entry) => entry.id === project.value))
    await rememberProject(paired, project.value);
  show(
    project.value
      ? tabState?.adPlaying
        ? "Moment unavailable while an ad is playing."
        : ""
      : "Choose a project.",
  );
};
for (const button of buttons) {
  button.addEventListener("click", async () => {
    for (const candidate of document.querySelectorAll("button"))
      candidate.disabled = true;
    show("Preparing capture…");
    try {
      if (!paired || !writable.some((entry) => entry.id === project.value))
        throw new Error("Choose a project.");
      const current = await connection();
      if (
        !current ||
        current.origin !== paired.origin ||
        current.key !== paired.key
      )
        throw new Error("The connection changed. Reopen the menu.");
      await rememberProject(paired, project.value);
      const response = await chrome.runtime.sendMessage({
        type: "vera.capture.start",
        kind: button.dataset.kind,
        windowId: await windowId,
      });
      if (!response?.ok)
        throw new Error(response?.error || "The capture could not be prepared");
      show("The VERA confirmation window is open.");
      setTimeout(() => window.close(), 250);
    } catch (error) {
      show(
        error instanceof Error
          ? error.message
          : "The capture could not be prepared",
      );
      renderActions();
      document.querySelector("#retry-capture").disabled = false;
    }
  });
}

document.querySelector("#retry-capture").onclick = async () => {
  const result = await chrome.runtime.sendMessage({
    type: "vera.capture.retry",
    windowId: await windowId,
  });
  if (result?.ok) window.close();
  else
    document.querySelector("#failure-message").textContent =
      result?.error || "Return to the source and save again.";
};

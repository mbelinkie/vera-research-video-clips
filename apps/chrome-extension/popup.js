import {
  connection,
  showRegistrationLink,
  gateway,
  captureProjects,
  captureConnection,
  rememberedProject,
  rememberProject,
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
const by = (id) => document.querySelector("#" + id);
const isWeb = () => ["page", "quote"].includes(tabState?.kind);
const topicKey = (value) =>
  value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
let topics = [],
  selected = [],
  topicGeneration = 0,
  panelMode = "";
let annotationGeneration = 0;
const drafts = new Map();
let activeDraftProject = "";
let pageDraftPort;
function saveState() {
  const save = tabState?.save;
  if (!save || save.projectId !== project.value) return null;
  // A new selection is a new quote, not the last one saved on this page.
  // A page saved by shortcut while these same words were highlighted is still
  // the save this menu is about.
  if (
    save.state === "saved" &&
    tabState.kind === "quote" &&
    (save.kind === "quote"
      ? save.selection && save.selection !== tabState.selection
      : !save.annotate ||
        !save.highlighted ||
        save.highlighted !== tabState.selection)
  )
    return null;
  return save;
}
function canAnnotate() {
  const save = saveState();
  return save?.state === "saved" && save.annotate;
}
function canLogQuoteAfterPageSave() {
  return (
    tabState?.kind === "quote" && canAnnotate() && saveState().kind === "page"
  );
}
function currentFields() {
  return { topics: [...selected], notes: by("toolbar-note").value };
}
function renderTopics() {
  const root = by("toolbar-topics");
  const results = by("toolbar-topic-results");
  const field = by("toolbar-topic-search");
  root.replaceChildren();
  results.replaceChildren();
  const recent = topics.slice(0, 4);
  const used = new Set(recent.map(topicKey));
  const chip = (name) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    const chosen = selected.some((value) => topicKey(value) === topicKey(name));
    button.setAttribute("aria-pressed", String(chosen));
    button.disabled = Boolean(canAnnotate() && chosen);
    button.onclick = () => {
      if (chosen)
        selected = selected.filter(
          (value) => topicKey(value) !== topicKey(name),
        );
      else if (selected.length < 50) selected.push(name);
      renderTopics();
      void annotate();
    };
    return button;
  };
  for (const name of [
    ...recent,
    ...selected.filter((name) => !used.has(topicKey(name))),
  ])
    root.append(chip(name));
  const control = (label, mode) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.className = mode === "new" ? "new-topic" : "more-topics";
    button.setAttribute("aria-expanded", String(panelMode === mode));
    button.onclick = () => {
      panelMode = panelMode === mode ? "" : mode;
      field.value = "";
      renderTopics();
      if (panelMode) field.focus();
    };
    root.append(button);
  };
  if (topics.length > 4) control("More topics…", "more");
  control("+ New topic", "new");
  by("toolbar-topic-panel").hidden = !panelMode;
  by("toolbar-new-topic-actions").hidden = panelMode !== "new";
  field.placeholder =
    panelMode === "new" ? "Name the new topic" : "Find a topic";
  field.setAttribute("aria-label", field.placeholder);
  const search = topicKey(field.value);
  if (panelMode === "more")
    for (const name of topics.filter(
      (name) => !used.has(topicKey(name)) && topicKey(name).includes(search),
    ))
      results.append(chip(name));
  by("toolbar-topic-add").disabled =
    !search ||
    selected.length >= 50 ||
    /[\u0000-\u001f\u007f]/u.test(field.value);
}
async function refreshTopics() {
  if (!isWeb() || !project.value || !paired) return;
  const generation = ++topicGeneration;
  const projectId = project.value;
  const account = paired;
  try {
    const names = await gateway(
      paired.origin,
      "projects/" + encodeURIComponent(projectId) + "/capture-topics",
      { search: "", expanded: true },
      paired.key,
    );
    if (
      generation !== topicGeneration ||
      project.value !== projectId ||
      account !== paired
    )
      return;
    if (
      !Array.isArray(names) ||
      !names.every((name) => typeof name === "string")
    )
      throw new Error("Topics unavailable");
    topics = names;
    by("toolbar-topic-status").textContent = "";
    renderTopics();
  } catch {
    if (generation === topicGeneration)
      by("toolbar-topic-status").textContent =
        "Could not load topics. Reopen the menu to try again.";
  }
}
function resetFields() {
  if (!isWeb()) return;
  if (activeDraftProject) drafts.set(activeDraftProject, currentFields());
  activeDraftProject = project.value;
  const saved = saveState();
  const draft =
    drafts.get(project.value) ?? (canAnnotate() ? saved : undefined);
  selected = [...(draft?.topics ?? [])];
  by("toolbar-note").value = draft?.notes ?? "";
  by("annotation-hint").textContent = canLogQuoteAfterPageSave()
    ? "Close the menu to add these details to the saved page."
    : "Added as you pick or type.";
  topics = [];
  panelMode = "";
  by("toolbar-topic-search").value = "";
  renderTopics();
  void refreshTopics();
}
function pageDraftChannel() {
  if (pageDraftPort) return pageDraftPort;
  const port = chrome.runtime.connect({ name: "vera.capture.page-draft" });
  pageDraftPort = port;
  // Port traffic keeps the worker alive while the menu holds a decision.
  const heartbeat = setInterval(
    () => port.postMessage({ type: "ping" }),
    20_000,
  );
  port.onDisconnect.addListener(() => {
    clearInterval(heartbeat);
    pageDraftPort = undefined;
  });
  return port;
}
function logQuoteWithPageDraft(message) {
  const port = pageDraftChannel();
  return new Promise((resolve, reject) => {
    const disconnected = () =>
      reject(new Error("Reopen the menu to try again."));
    const receive = (response) => {
      port.onDisconnect.removeListener(disconnected);
      port.onMessage.removeListener(receive);
      resolve(response);
    };
    port.onDisconnect.addListener(disconnected);
    port.onMessage.addListener(receive);
    port.postMessage({ ...message, type: "quote", saveId: saveState().id });
  });
}
async function annotate() {
  if (!canAnnotate()) return;
  const generation = ++annotationGeneration;
  const save = saveState();
  const fields = currentFields();
  if (canLogQuoteAfterPageSave()) {
    pageDraftChannel().postMessage({
      type: "draft",
      saveId: save.id,
      tabId: tabState.tabId,
      urlDigest: tabState.urlDigest,
      ...fields,
    });
    return;
  }
  // The menu reads the save once. Keep what was added since, or coming back
  // from another project would restore, and then send, the older note.
  Object.assign(save, fields);
  try {
    const response = await chrome.runtime.sendMessage({
      type: "vera.capture.annotation",
      saveId: save.id,
      windowId: await windowId,
      ...fields,
    });
    if (!response?.ok)
      throw new Error(response?.error || "Could not update the save.");
    if (generation === annotationGeneration)
      by("annotation-hint").textContent = "Added as you pick or type.";
  } catch (error) {
    if (generation === annotationGeneration)
      by("annotation-hint").textContent =
        error.message + " Reopen the menu to try again.";
  }
}
by("toolbar-topic-search").oninput = () => {
  renderTopics();
  if (panelMode !== "more") return;
  const generation = ++topicGeneration;
  const id = project.value;
  const search = by("toolbar-topic-search").value.trim();
  if (!search) {
    void refreshTopics();
    return;
  }
  void gateway(
    paired.origin,
    "projects/" + encodeURIComponent(id) + "/capture-topics",
    { search },
    paired.key,
  ).then(
    (names) => {
      if (
        generation !== topicGeneration ||
        id !== project.value ||
        panelMode !== "more" ||
        !Array.isArray(names)
      )
        return;
      const recent = topics.slice(0, 4);
      topics = [
        ...new Map(
          [...recent, ...topics, ...names].map((name) => [
            topicKey(name),
            name,
          ]),
        ).values(),
      ];
      renderTopics();
    },
    () => {},
  );
};
by("toolbar-topic-cancel").onclick = () => {
  panelMode = "";
  renderTopics();
};
by("toolbar-topic-add").onclick = () => {
  const name = by("toolbar-topic-search").value.trim();
  if (
    !name ||
    name.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(name) ||
    selected.length >= 50
  )
    return;
  if (!selected.some((value) => topicKey(value) === topicKey(name)))
    selected.push(name);
  panelMode = "";
  renderTopics();
  void annotate();
};
by("toolbar-note").oninput = () => void annotate();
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
  const save = saveState();
  const blocksNewSave = save && save.state !== "queued";
  for (const button of buttons) {
    button.hidden =
      !project.value ||
      !applicable.includes(button.dataset.kind) ||
      Boolean(
        blocksNewSave &&
        isWeb() &&
        // The page is saved; its highlighted words are not logged yet.
        !(button.dataset.kind === "quote" && canLogQuoteAfterPageSave()),
      ) ||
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
  if (isWeb()) {
    const fields = by("web-save-fields");
    const statusBox = by("web-save-status");
    fields.hidden =
      !project.value ||
      Boolean(blocksNewSave && !canAnnotate()) ||
      (tabState.kind === "page" && Boolean(savedSource) && !canAnnotate());
    statusBox.hidden = !save;
    by("quote-page-hint").hidden =
      tabState.kind !== "quote" || Boolean(blocksNewSave) || !project.value;
    by("annotation-hint").hidden = !canAnnotate();
    if (save) {
      saved.hidden = true;
      statusBox.dataset.state = save.state;
      by("web-save-heading").textContent =
        save.state === "saved"
          ? "✓ Saved"
          : save.state === "saving"
            ? "Saving…"
            : save.state === "queued"
              ? "Waiting to send"
              : "Couldn’t finish saving";
      by("web-save-message").textContent = save.message;
      const href = sourceLink(save.sourceId, save.projectId);
      if (href && save.state === "saved" && !save.annotate) {
        open.href = href;
        open.hidden = false;
      } else open.hidden = true;
      by("last-failure").hidden = save.state !== "failed";
      by("failure-message").textContent =
        save.state === "failed" ? save.message : "";
      // The box above already gives the reason; say it once.
      by("failure-message").hidden = true;
      by("retry-capture").hidden = save.state !== "failed";
      by("keep-part").hidden = !save.canKeepPart;
      by("dismiss-save").hidden = save.state !== "failed";
      project.disabled = save.state === "saving";
    } else {
      project.disabled = false;
      by("dismiss-save").hidden = true;
      if (tabState.save) by("last-failure").hidden = true;
    }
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
    const menuWindowId = await windowId;
    const result = await chrome.runtime.sendMessage({
      type: "vera.capture.toolbar-state",
      windowId: menuWindowId,
    });
    if (!result?.ok) throw new Error("The current tab could not be read.");
    tabState = { ...result, windowId: menuWindowId };
    document.body?.classList.toggle("web-toolbar", isWeb());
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
        void showRegistrationLink(document.querySelector("#ask-account"));
        document.querySelector("#connect-link").hidden = false;
        throw new Error(
          "Connect Chrome to VERA. You do this once. It lasts 30 days.",
        );
      }
      const home = document.querySelector("#open-vera");
      home.href = new URL("/", paired.origin).href;
      home.hidden = false;
      if (isWeb()) paired = await captureConnection(paired);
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
          (writable.some((entry) => entry.id === result.save?.projectId) &&
            result.save.projectId) ||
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
        resetFields();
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
    if (!saveState() && failure?.status?.ok === false) {
      document.querySelector("#last-failure").hidden = false;
      document.querySelector("#failure-message").hidden = false;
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
  void refreshRecoverable().catch(() => {});
})();

project.onchange = async () => {
  resetFields();
  void refreshSource();
  void refreshRecoverable().catch(() => {});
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
      const request = {
        type: "vera.capture.start",
        kind: button.dataset.kind,
        windowId: tabState.windowId,
        ...(isWeb()
          ? {
              tabId: tabState.tabId,
              urlDigest: tabState.urlDigest,
              url: tabState.url,
              selection: tabState.selection,
              projectId: project.value,
              ...currentFields(),
            }
          : tabState.kind === "youtube"
            ? {
                tabId: tabState.tabId,
                urlDigest: tabState.urlDigest,
                title: tabState.title,
              }
            : {}),
      };
      let response;
      if (button.dataset.kind === "quote" && canLogQuoteAfterPageSave()) {
        response = await logQuoteWithPageDraft(request);
      } else {
        const current = await connection();
        if (
          !current ||
          current.origin !== paired.origin ||
          current.key !== paired.key
        )
          throw new Error("The connection changed. Reopen the menu.");
        await rememberProject(paired, request.projectId ?? project.value);
        response = await chrome.runtime.sendMessage(request);
      }
      if (!response?.ok)
        throw new Error(response?.error || "The capture could not be prepared");
      if (isWeb()) window.close();
      else {
        show("The VERA confirmation window is open.");
        setTimeout(() => window.close(), 250);
      }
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

async function retryCapture(keepPart = false) {
  const result = await chrome.runtime.sendMessage({
    type: "vera.capture.retry",
    windowId: await windowId,
    ...(saveState() ? { saveId: saveState().id, keepPart } : {}),
  });
  if (result?.ok) window.close();
  else {
    by("failure-message").hidden = false;
    by("failure-message").textContent =
      result?.error || "Return to the source and save again.";
  }
}
by("retry-capture").onclick = () => retryCapture();
by("keep-part").onclick = () => retryCapture(true);
by("dismiss-save").onclick = async () => {
  const save = saveState();
  if (!save) return;
  const response = await chrome.runtime.sendMessage({
    type: "vera.capture.dismiss",
    saveId: save.id,
    windowId: await windowId,
  });
  if (!response?.ok) {
    show(response?.error || "Could not start over.");
    return;
  }
  tabState.save = null;
  by("last-failure").hidden = true;
  renderActions();
  void refreshRecoverable().catch(() => {});
};

// Failed jobs are discoverable independently of tab ids. A retry requiring
// fresh pixels still must be started on the original page, never another site.
async function refreshRecoverable() {
  const response = await chrome.runtime.sendMessage({
    type: "vera.capture.recoverable",
  });
  if (!response?.ok || !Array.isArray(response.saves)) return;
  const root = by("recoverable-list");
  root.replaceChildren();
  const entries = response.saves.filter(
    (job) => job.id !== saveState()?.id && job.state !== "queued",
  );
  for (const job of entries) {
    const li = document.createElement("li");
    li.textContent = [
      job.kind === "quote" ? "Quote" : "Page",
      job.projectName,
      job.sourceUrl,
      job.selection,
      job.notes,
      job.message,
    ]
      .filter(Boolean)
      .join(" · ");
    if (job.state === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Try again";
      retry.onclick = async () => {
        const result = await chrome.runtime.sendMessage({
          type: "vera.capture.retry",
          saveId: job.id,
          windowId: await windowId,
          detached: !job.needsSource,
        });
        if (result?.ok) window.close();
        else
          show(result?.error || "Return to the original page and try again.");
      };
      li.append(retry);
      if (job.canKeepPart) {
        const keep = document.createElement("button");
        keep.type = "button";
        keep.textContent = "Keep this part";
        keep.onclick = async () => {
          const result = await chrome.runtime.sendMessage({
            type: "vera.capture.retry",
            saveId: job.id,
            detached: true,
            keepPart: true,
          });
          if (result?.ok) window.close();
          else show(result?.error || "Could not keep this part.");
        };
        li.append(keep);
      }
    }
    root.append(li);
  }
  by("recoverable-saves").hidden = !entries.length;
}

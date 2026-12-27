import {
  connection,
  gateway,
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
function renderActions() {
  for (const button of buttons) {
    button.hidden = !project.value || !applicable.includes(button.dataset.kind);
    button.disabled = button.hidden;
  }
}
const buttons = [...document.querySelectorAll("button[data-kind]")];
void (async () => {
  try {
    const result = await chrome.runtime.sendMessage({
      type: "vera.capture.toolbar-state",
    });
    if (!result?.ok) throw new Error("The current tab could not be read.");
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
      if (!paired) throw new Error("Connect to VERA in Settings.");
      writable = await gateway(paired.origin, "projects", {}, paired.key);
      if (!writable.length) {
        show("You don't have a project to save to yet");
        const link = document.querySelector("#new-project");
        link.href = new URL("/", paired.origin).href;
        link.hidden = false;
      } else {
        project.replaceChildren(new Option("Choose a project", ""));
        for (const entry of writable)
          project.add(new Option(entry.name, entry.id));
        project.value =
          (await rememberedProject(paired, writable)) ||
          (writable.length === 1 ? writable[0].id : "");
        document.querySelector("#project-field").hidden = false;
        renderActions();
        show(project.value ? "" : "Choose a project.");
      }
    }
  } catch (error) {
    show(
      error instanceof Error
        ? error.message
        : "The current tab could not be read.",
    );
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
  if (paired && writable.some((entry) => entry.id === project.value))
    await rememberProject(paired, project.value);
  renderActions();
  show(project.value ? "" : "Choose a project.");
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
      for (const candidate of document.querySelectorAll("button"))
        candidate.disabled = candidate.hidden;
    }
  });
}

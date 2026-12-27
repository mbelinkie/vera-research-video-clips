const status = document.querySelector("#status");

function show(message) {
  status.textContent = message;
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
    const kinds =
      result.kind === "youtube" ? ["youtube-moment", "youtube"] : [result.kind];
    for (const button of buttons) {
      button.hidden = !kinds.includes(button.dataset.kind);
      button.disabled = button.hidden;
    }
    show(
      result.kind === "restricted"
        ? "Chrome won't let VERA read this page."
        : result.kind === "local-pdf"
          ? "Add this file in Research."
          : "",
    );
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

for (const button of buttons) {
  button.addEventListener("click", async () => {
    for (const candidate of document.querySelectorAll("button"))
      candidate.disabled = true;
    show("Preparing capture…");
    try {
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

const status = document.querySelector("#status");

function show(message) {
  status.textContent = message;
}

const buttons = [...document.querySelectorAll("button[data-kind]")];
void (async () => {
  let pdf = false;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "vera.capture.tab-kind",
    });
    pdf = result?.ok === true && result.pdf === true;
  } catch {
    // Keep the ordinary actions available when detection is unavailable.
  }
  for (const button of buttons) {
    button.hidden = pdf !== (button.dataset.kind === "pdf");
    button.disabled = button.hidden;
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

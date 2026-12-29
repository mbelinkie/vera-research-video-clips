import {
  connection,
  DEFAULT_VERA_ORIGIN,
  gateway,
  veraOrigin,
  verifiedConnection,
  captureProjects,
  captureConnection,
} from "./connect.js";
import { saves } from "./src/offline-saves.mjs";
const byId = (id) => document.getElementById(id);
let saved = await connection();
let approvalUrl;
let verificationTimer;
let waitingSince;
const origin = byId("origin");
const status = byId("status");
function refresh() {
  origin.value = saved?.origin ?? DEFAULT_VERA_ORIGIN;
  byId("server-address").textContent = origin.value;
  byId("check").hidden = !saved;
  byId("disconnect").hidden = !saved;
}
refresh();
byId("different-address").onclick = () => {
  byId("address-field").hidden = false;
  origin.focus();
};
byId("change-shortcuts").onclick = () =>
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
async function showConnected() {
  const verified = await verifiedConnection(saved);
  if (saved?.key !== verified.key || saved?.origin !== verified.origin) return;
  saved = verified;
  void captureProjects(verified).catch(() => {});
  void saves
    .replay()
    .then(showWaiting)
    .catch(() => {});
  clearInterval(verificationTimer);
  byId("connection-details").hidden = false;
  byId("connect").hidden = true;
  byId("pair").hidden = true;
  byId("check").hidden = true;
  byId("heading").textContent = "Settings";
  status.textContent = "Connected. You can close Settings.";
  byId("account").textContent = verified.account;
  byId("expires").textContent = new Date(verified.expiresAt).toLocaleDateString(
    undefined,
    { month: "long", day: "numeric", year: "numeric" },
  );
  byId("command-list").replaceChildren();
  for (const command of await chrome.commands.getAll()) {
    if (!["log-quote", "save-page"].includes(command.name)) continue;
    const title = document.createElement("dt");
    title.textContent =
      command.name === "log-quote" ? "Log quote" : "Save page";
    const shortcut = document.createElement("dd");
    shortcut.textContent = command.shortcut || "Not set";
    byId("command-list").append(title, shortcut);
  }
  if (new URLSearchParams(location.search).has("welcome") && waitingSince) {
    location.replace("welcome.html?connected");
  }
}
if (saved) void showConnected().catch(() => {});
byId("connect").onsubmit = async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const address = veraOrigin(origin.value);
    if (saved && saved.origin !== address)
      throw new Error(
        "Disconnect the current server before changing the address.",
      );
    const host = new URL(address);
    if (
      !(await chrome.permissions.request({
        origins: [host.protocol + "//" + host.hostname + "/*"],
      }))
    )
      throw new Error("Permission to contact this VERA server is required.");
    if (saved) {
      try {
        await showConnected();
        status.textContent = "Already connected. You can close Settings.";
        return;
      } catch (error) {
        if (!error.message.startsWith("Connect the extension")) throw error;
      }
    }
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const hex = (value) =>
      Array.from(value, (x) => x.toString(16).padStart(2, "0")).join("");
    const digest = hex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    );
    const { requestId, code } = await gateway(address, "pair", { digest });
    if (!/^[0-9a-f-]{36}$/.test(requestId) || !/^\d{8}$/.test(code))
      throw new Error("This server did not return a VERA connection code.");
    saved = { origin: address, key: hex(bytes) };
    await chrome.storage.local.set({ connection: saved });
    refresh();
    approvalUrl = address + "/?chrome-pair#" + requestId;
    byId("code").textContent = code.slice(0, 4) + " " + code.slice(4);
    byId("pair").hidden = false;
    status.textContent = "Waiting for approval.";
    waitingSince = Date.now();
    clearInterval(verificationTimer);
    verificationTimer = setInterval(() => {
      if (Date.now() - waitingSince >= 5 * 60_000) {
        clearInterval(verificationTimer);
        return;
      }
      void showConnected().catch(() => {});
    }, 3000);
    await chrome.tabs.create({ url: approvalUrl });
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
byId("approve").onclick = () => chrome.tabs.create({ url: approvalUrl });
byId("check").onclick = async () => {
  try {
    await showConnected();
    status.textContent = "Connected. You can close Settings.";
    byId("pair").hidden = true;
  } catch (error) {
    status.textContent = error.message;
  }
};
byId("disconnect").onclick = async () => {
  if (!saved) return;
  try {
    if (
      (await saves.list()).length &&
      !window.confirm(
        "Some saves are still waiting. Disconnect? They will be kept until you connect to their original account.",
      )
    )
      return;
    try {
      await gateway(saved.origin, "disconnect", {}, saved.key);
    } catch (error) {
      if (!error.message.startsWith("Connect the extension")) throw error;
    }
    await chrome.storage.local.remove([
      "connection",
      "lastCaptureProject",
      "captureAccount",
      "captureProjects",
    ]);
    clearInterval(verificationTimer);
    const host = new URL(saved.origin);
    await chrome.permissions.remove({
      origins: [host.protocol + "//" + host.hostname + "/*"],
    });
    saved = undefined;
    byId("connection-details").hidden = true;
    byId("connect").hidden = false;
    byId("heading").textContent = "Connect Chrome to VERA";
    byId("pair").hidden = true;
    refresh();
    status.textContent = "Disconnected.";
    void showWaiting();
  } catch {
    status.textContent =
      "Unable to revoke the connection. Reconnect to the server and retry.";
  }
};

async function showWaiting() {
  const entries = await saves.list();
  const section = byId("waiting-saves");
  section.hidden = !entries.length;
  const list = byId("waiting-list");
  list.replaceChildren();
  if (!entries.length) return;
  let paired;
  try {
    const current = await connection();
    if (current) paired = await captureConnection(current);
  } catch {
    // No verified account: keep the queue, show only the number waiting.
  }
  let other = 0;
  for (const entry of entries) {
    if (
      !paired?.accountId ||
      paired.accountId !== entry.accountId ||
      paired.origin !== entry.origin
    ) {
      other++;
      continue;
    }
    const li = document.createElement("li");
    const kind =
      entry.kind === "youtube"
        ? entry.body.youtubeDetails?.kind === "moment"
          ? "Moment"
          : "Video"
        : entry.kind === "pdf"
          ? "PDF"
          : entry.kind;
    li.textContent =
      kind +
      (entry.projectName ? " · " + entry.projectName : "") +
      " · " +
      new Date(entry.savedAt).toLocaleString();
    if (entry.problem === "connection" || paired.expired)
      li.append(" — Connect…");
    else if (
      entry.problem === "project" &&
      (!entry.wholePage || entry.parentIntent) &&
      !paired.offline
    ) {
      li.append(" — Choose another project ");
      const select = document.createElement("select");
      select.add(new Option("Choose a project", ""));
      for (const project of await captureProjects(paired))
        if (project.id !== entry.projectId)
          select.add(new Option(project.name, project.id));
      const button = document.createElement("button");
      button.textContent = "Save";
      button.onclick = async () => {
        if (!select.value) return;
        button.disabled = true;
        try {
          await saves.move(
            entry.id,
            select.value,
            select.selectedOptions[0].text,
          );
          await showWaiting();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      };
      li.append(select, button);
    } else if (entry.problem === "project") {
      li.append(
        " — The original project is unavailable; this save is still here.",
      );
    } else if (entry.problem === "picture") {
      li.append(" — Picture could not be kept. ");
      const words = document.createElement("p");
      words.textContent = [
        entry.body.title,
        entry.body.altText,
        entry.body.credit,
        (entry.body.page?.words ?? [])
          .map((word) => (word.before ?? "") + word.text)
          .join(""),
        ...(entry.body.topics ?? []),
      ]
        .filter(Boolean)
        .join(" · ");
      li.append(words);
    } else if (entry.problem === "review") {
      li.append(
        entry.retryAt
          ? " — VERA could not get this yet. It will try again."
          : " — VERA could not keep this save; it is still here.",
      );
      const words = document.createElement("p");
      words.textContent = [
        entry.body.youtubeDetails?.reason,
        entry.body.youtubeDetails?.note,
        entry.body.quote?.text,
        entry.body.notes,
        ...(entry.body.topics ?? []),
      ]
        .filter(Boolean)
        .join(" · ");
      li.append(words);
    }
    list.append(li);
  }
  byId("waiting-summary").textContent = other
    ? other + " waiting for their original connection."
    : "";
}
void showWaiting().catch(() => {});
setInterval(() => void showWaiting().catch(() => {}), 15_000);

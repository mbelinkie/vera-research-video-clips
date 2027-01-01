import {
  connection,
  DEFAULT_VERA_ORIGIN,
  gateway,
  OTHER_SERVERS_ALLOWED,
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
byId("different-address").hidden = !OTHER_SERVERS_ALLOWED;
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
    void showWaiting().catch(() => {});
  } catch {
    status.textContent =
      "Unable to revoke the connection. Reconnect to the server and retry.";
  }
};

// The rows on screen, by save. A refresh reuses the row of a save that has not
// changed, so a menu someone is using keeps its place and its choice.
const rows = new Map();
let showing;
let showAgain = false;

/** Refreshes run one after another. One asked for meanwhile runs once more. */
function showWaiting() {
  showAgain = true;
  showing ??= (async () => {
    try {
      while (showAgain) {
        showAgain = false;
        await refreshWaiting();
        await refreshRecoverable();
      }
    } finally {
      showing = undefined;
    }
  })();
  return showing;
}

async function refreshWaiting() {
  const entries = await saves.list();
  const section = byId("waiting-saves");
  let paired;
  if (entries.length)
    try {
      const current = await connection();
      if (current) paired = await captureConnection(current);
    } catch {
      // No verified account: keep the queue, show only the number waiting.
    }
  const own = entries.filter(
    (entry) =>
      paired?.accountId &&
      paired.accountId === entry.accountId &&
      paired.origin === entry.origin,
  );
  const canMove = (entry) =>
    entry.problem === "project" && (!entry.wholePage || entry.parentIntent);
  let projects;
  if (!paired?.offline && own.some(canMove))
    projects = await captureProjects(paired).catch(() => undefined);
  const wanted = own.map((entry) => {
    const shown = rows.get(entry.id);
    // Everything the row says or offers. The captured words never change.
    const saved = JSON.stringify([
      entry.projectId,
      entry.projectName,
      entry.problem,
      Boolean(entry.retryAt),
      Boolean(paired.expired),
    ]);
    const choices = canMove(entry) ? projects : undefined;
    const offered = JSON.stringify(choices?.map(({ id, name }) => [id, name]));
    // Without an answer from VERA just now, the choices shown still stand.
    if (
      shown?.saved === saved &&
      (shown.offered === offered || (canMove(entry) && !choices))
    )
      return [entry.id, shown];
    const row = waitingRow(entry, paired, choices);
    return [entry.id, { ...row, saved, offered }];
  });

  // From here on nothing waits, so the list is never half drawn. A row that
  // stays is not touched: moving it would close its menu.
  const list = byId("waiting-list");
  const keep = new Map(wanted);
  for (const [id, shown] of rows) {
    const row = keep.get(id);
    if (!row) shown.li.remove();
    else if (row !== shown) replaceRow(shown, row);
  }
  rows.clear();
  wanted.forEach(([id, row], index) => {
    if (list.children[index] !== row.li)
      list.insertBefore(row.li, list.children[index] ?? null);
    rows.set(id, row);
  });
  const other = entries.length - own.length;
  byId("waiting-summary").textContent = other
    ? other + " waiting for their original connection."
    : "";
  section.hidden = !entries.length;
}

/** When the projects on offer change, the choice made so far carries over. */
function replaceRow(before, after) {
  const focused = document.activeElement === before.select;
  before.li.replaceWith(after.li);
  if (!before.select || !after.select) return;
  const chosen = before.select.value;
  if ([...after.select.options].some(({ value }) => value === chosen))
    after.select.value = chosen;
  if (focused) after.select.focus();
}

function action(label, run) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.onclick = async () => {
    button.disabled = true;
    try {
      await run();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  return button;
}

/** The file's own address, to open or download it from. */
function fileLink(address) {
  const link = document.createElement("a");
  link.textContent = address;
  if (/^https?:\/\//iu.test(address)) link.href = address;
  link.target = "_blank";
  link.rel = "noreferrer";
  return link;
}

function waitingRow(entry, paired, projects) {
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
  else if (entry.problem === "project" && projects) {
    li.append(" — Choose another project ");
    const select = document.createElement("select");
    select.add(new Option("Choose a project", ""));
    for (const project of projects)
      if (project.id !== entry.projectId)
        select.add(new Option(project.name, project.id));
    li.append(
      select,
      action("Save", async () => {
        if (!select.value) return;
        await saves.move(
          entry.id,
          select.value,
          select.selectedOptions[0].text,
        );
        await showWaiting();
      }),
    );
    return { li, select };
  } else if (entry.problem === "project") {
    li.append(
      " — The original project is unavailable; this save is still here.",
    );
  } else if (entry.problem === "site") {
    li.append(
      entry.kind === "pdf"
        ? " — The website was too slow to send this PDF. Try again, or download it and add the file in Research."
        : " — The website was too slow to send this audio. Try again, or download it and add the file in Research.",
    );
    const file = document.createElement("p");
    file.append(fileLink(entry.body.url));
    li.append(
      file,
      action("Try again", async () => {
        const result = await saves.retry(entry.id);
        status.textContent = !result?.problem
          ? result?.queued
            ? "VERA can’t be reached. It will be sent when VERA is back."
            : "Saved."
          : result.problem === "site"
            ? "The website is still too slow."
            : "Your save is still here.";
        await showWaiting();
      }),
      " ",
      action("Remove", async () => {
        if (
          !window.confirm(
            "Remove this save? It has not reached VERA, and it can’t be brought back.",
          )
        )
          return;
        await saves.discard(entry.id);
        await showWaiting();
      }),
    );
  } else if (entry.problem === "picture") {
    li.append(" — Picture could not be kept. ");
    li.append(
      words([
        entry.body.title,
        entry.body.altText,
        entry.body.credit,
        (entry.body.page?.words ?? [])
          .map((word) => (word.before ?? "") + word.text)
          .join(""),
        ...(entry.body.topics ?? []),
      ]),
    );
  } else if (entry.problem === "review") {
    li.append(
      entry.retryAt
        ? " — VERA could not get this yet. It will try again."
        : " — VERA could not keep this save; it is still here.",
      words([
        entry.body.youtubeDetails?.reason,
        entry.body.youtubeDetails?.note,
        entry.body.quote?.text,
        entry.body.notes,
        ...(entry.body.topics ?? []),
      ]),
    );
  }
  return { li };
}

function words(parts) {
  const text = document.createElement("p");
  text.textContent = parts.filter(Boolean).join(" · ");
  return text;
}

async function refreshRecoverable() {
  const response = await chrome.runtime.sendMessage({
    type: "vera.capture.recoverable",
  });
  if (!response?.ok || !Array.isArray(response.saves)) return;
  const entries = response.saves.filter((job) => job.state !== "queued");
  const list = byId("recoverable-list");
  list.replaceChildren();
  for (const job of entries) {
    const li = document.createElement("li");
    li.textContent = [
      job.kind === "quote" ? "Quote" : "Page",
      job.projectName,
      job.message,
    ]
      .filter(Boolean)
      .join(" · ");
    if (job.sourceUrl) li.append(fileLink(job.sourceUrl));
    li.append(words([job.selection, job.notes, ...(job.topics ?? [])]));
    if (job.state === "failed") {
      if (job.needsSource)
        li.append(
          "Open the original page, reselect the original words for a quote, and try again from the VERA toolbar.",
        );
      else li.append(action("Try again", () => retryRecoverable(job.id)));
      if (job.canKeepPart)
        li.append(
          action("Keep this part", () => retryRecoverable(job.id, true)),
        );
      if (job.canRemove)
        li.append(
          " ",
          action("Remove", async () => {
            if (
              !window.confirm(
                job.quickSaved
                  ? "Remove this from the list? What is already in VERA stays there."
                  : "Remove this save? It has not reached VERA, and it can’t be brought back.",
              )
            )
              return;
            const result = await chrome.runtime.sendMessage({
              type: "vera.capture.remove",
              saveId: job.id,
            });
            if (!result?.ok)
              throw new Error(result?.error || "Could not remove this save.");
            await showWaiting();
          }),
        );
    }
    list.append(li);
  }
  byId("recoverable-saves").hidden = !entries.length;
}
async function retryRecoverable(saveId, keepPart = false) {
  const result = await chrome.runtime.sendMessage({
    type: "vera.capture.retry",
    saveId,
    detached: true,
    keepPart,
  });
  if (!result?.ok)
    throw new Error(result?.error || "Could not retry this save.");
  await showWaiting();
}

void showWaiting().catch(() => {});
setInterval(() => void showWaiting().catch(() => {}), 15_000);

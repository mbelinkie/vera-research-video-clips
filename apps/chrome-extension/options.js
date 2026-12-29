import {
  connection,
  DEFAULT_VERA_ORIGIN,
  gateway,
  veraOrigin,
  verifiedConnection,
  pendingEnrollment,
  enrollmentStatus,
  clearEnrollment,
  cancelEnrollment,
} from "./connect.js";
const byId = (id) => document.getElementById(id);
let saved = await connection();
let scope = await pendingEnrollment();
const enrollmentIntent = new URLSearchParams(location.search).has("enrollment");
let approvalUrl;
let verificationTimer;
let waitingSince;
const origin = byId("origin");
const status = byId("status");
function refresh() {
  origin.value = saved?.origin ?? scope?.origin ?? DEFAULT_VERA_ORIGIN;
  byId("server-address").textContent = origin.value;
  byId("check").hidden = !saved;
  byId("disconnect").hidden = !saved;
  byId("different-address").hidden = Boolean(scope);
  byId("cancel-enrollment").hidden = !scope;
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
  if (scope && saved.enrollment && saved.origin === scope.origin) {
    await clearEnrollment(scope);
    scope = undefined;
    refresh();
  }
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
if (scope && !saved) {
  status.textContent =
    "Connect with the account that accepted your invitation.";
} else if (!scope && !saved && enrollmentIntent) {
  status.textContent =
    "This setup expired. Open your original invitation again.";
  byId("connect").hidden = true;
}
byId("connect").onsubmit = async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const address = veraOrigin(origin.value);
    if (scope && address !== scope.origin)
      throw new Error("Connect to the server that issued your invitation.");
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
    if (!scope && (enrollmentIntent || saved?.enrollment))
      throw new Error(
        "This setup expired. Disconnect and open your invitation again.",
      );
    if (scope && (await enrollmentStatus(scope)) !== "ready")
      throw new Error(
        "Your account is not ready. Return to your invitation progress.",
      );
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const hex = (value) =>
      Array.from(value, (x) => x.toString(16).padStart(2, "0")).join("");
    const digest = hex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    );
    const { requestId, code } = await gateway(address, "pair", {
      digest,
      ...(scope ? { enrollmentKey: scope.key } : {}),
    });
    if (!/^[0-9a-f-]{36}$/.test(requestId) || !/^\d{8}$/.test(code))
      throw new Error("This server did not return a VERA connection code.");
    saved = {
      origin: address,
      key: hex(bytes),
      ...(scope ? { enrollment: true } : {}),
    };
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
    try {
      await gateway(saved.origin, "disconnect", {}, saved.key);
    } catch (error) {
      if (!error.message.startsWith("Connect the extension")) throw error;
    }
    await chrome.storage.local.remove([
      "connection",
      "lastCaptureProject",
      "captureAccount",
    ]);
    if (scope && scope.origin === saved.origin) {
      await cancelEnrollment(scope);
      scope = undefined;
    }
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
    if (enrollmentIntent) location.replace("options.html");
  } catch {
    status.textContent =
      "Unable to revoke the connection. Reconnect to the server and retry.";
  }
};
byId("cancel-enrollment").onclick = async () => {
  if (!scope) return;
  if (saved) {
    status.textContent = "Disconnect first to cancel this setup.";
    return;
  }
  await cancelEnrollment(scope);
  scope = undefined;
  location.replace("options.html");
};

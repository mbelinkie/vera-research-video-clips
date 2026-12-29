import {
  connection,
  showRegistrationLink,
  verifiedConnection,
  gateway,
  rememberedProject,
  pendingEnrollment,
  enrollmentStatus,
  cancelEnrollment,
  clearEnrollment,
  beginInstalledInvitation,
} from "./connect.js";
if (new URLSearchParams(location.search).has("connected")) {
  try {
    const paired = await verifiedConnection(await connection());
    const projects = await gateway(paired.origin, "projects", {}, paired.key);
    const projectId =
      (await rememberedProject(paired, projects)) ||
      (projects.length === 1 ? projects[0].id : "");
    const url = new URL("/", paired.origin);
    if (projectId) url.searchParams.set("projectId", projectId);
    document.querySelector("#open-vera").href = url.href;
    document.querySelector("#open-vera").hidden = false;
    document.querySelector("#ready").hidden = false;
    document.querySelector("#welcome").hidden = true;
  } catch {
    // If disconnected, the ordinary welcome remains available.
  }
}

if (!document.querySelector("#welcome").hidden) {
  const saved = await connection().catch(() => undefined);
  const scope = await pendingEnrollment().catch(() => undefined);
  if (scope) {
    const section = document.querySelector("#enrollment");
    const normal = document.querySelector("#welcome");
    const heading = document.querySelector("#enrollment-heading");
    const status = document.querySelector("#enrollment-status");
    const connect = document.querySelector("#enrollment-connect");
    const tab = document.querySelector("#invitation-tab");
    let stopped = false;
    let timer;
    normal.hidden = true;
    section.hidden = false;
    const fallback = () => {
      stopped = true;
      clearTimeout(timer);
      connect.hidden = true;
      section.hidden = true;
      normal.hidden = false;
      void showRegistrationLink(
        document.querySelector("#ask-account"),
        saved?.origin,
      );
    };
    tab.onclick = async () => {
      try {
        const original = await chrome.tabs.get(scope.tabId);
        if (new URL(original.url).origin !== scope.origin) throw new Error();
        await chrome.tabs.update(scope.tabId, { active: true });
      } catch {
        status.textContent = "Open the original invitation again in Chrome.";
      }
    };
    document.querySelector("#cancel-enrollment").onclick = async () => {
      stopped = true;
      clearTimeout(timer);
      await cancelEnrollment(scope);
      fallback();
    };
    async function refresh() {
      connect.hidden = true;
      try {
        const state = await enrollmentStatus(scope);
        if (stopped) return;
        if (state === "unavailable") {
          await clearEnrollment(scope);
          status.textContent =
            "This setup expired. Open the original invitation again.";
          heading.textContent = "Set up your account";
          return;
        }
        heading.textContent =
          state === "ready"
            ? "You’re in"
            : state === "waiting"
              ? "You’re all set"
              : "Set up your account";
        status.textContent =
          state === "ready"
            ? "Connect Chrome using the account that accepted the invitation."
            : state === "waiting"
              ? "Matthew still needs to approve you. We’ll check while this page is open."
              : "Continue setting up your account in the VERA tab.";
        connect.hidden = state !== "ready";
      } catch {
        if (!stopped) {
          heading.textContent = "Set up your account";
          status.textContent =
            "Checking your access. Check your connection and try again.";
        }
      }
      if (!stopped) timer = setTimeout(() => void refresh(), 15000);
    }
    void refresh();
  } else
    void showRegistrationLink(
      document.querySelector("#ask-account"),
      saved?.origin,
    );
}

// Fresh-install recovery does not read tabs or the clipboard. The person
// supplies the original invitation and grants only its server's permission.
const install = document.querySelector("#install-invitation");
if (install) {
  install.onsubmit = async (event) => {
    event.preventDefault();
    const input = document.querySelector("#invitation-link");
    const status = document.querySelector("#install-status");
    const button = event.submitter;
    button.disabled = true;
    const value = input.value;
    input.value = "";
    try {
      await beginInstalledInvitation(value);
      location.replace("welcome.html");
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}

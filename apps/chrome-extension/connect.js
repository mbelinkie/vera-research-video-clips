export const DEFAULT_VERA_ORIGIN = "http://127.0.0.1:43112";

export function veraOrigin(value) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Enter the HTTPS address of VERA, or its local address.");
  return url.origin;
}
export async function connection() {
  await chrome.storage.local.setAccessLevel({
    accessLevel: "TRUSTED_CONTEXTS",
  });
  return (await chrome.storage.local.get("connection")).connection;
}
async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
export async function gateway(origin, path, body, key) {
  const response = await fetch(veraOrigin(origin) + "/extension/v1/" + path, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...(key && { "x-vera-capture-key": key }),
    },
    body: JSON.stringify(body),
    // Read-only admission and source lookups should not hold the capture
    // window open for a full upload timeout when the server is asleep.
    signal: AbortSignal.timeout(
      /(?:^|\/)(?:connection-info|projects|capture-source|capture-topics|youtube-source)$/.test(
        path,
      )
        ? 5_000
        : 90_000,
    ),
  }).catch(() => {
    // Chrome's own words ("Failed to fetch") say nothing a person can use.
    throw Object.assign(
      new Error("VERA can’t be reached. Check your connection."),
      { temporary: true },
    );
  });
  if (!response.ok) {
    // Preserve actionable, authorized Why conflicts from the catalog.
    if (response.status === 409) {
      const payload = await response.json().catch(() => null);
      const message = payload?.error?.message;
      if (
        payload?.error?.code === "conflict" &&
        typeof message === "string" &&
        (message === "Your Why changed; reload to see it before saving." ||
          message.startsWith("Why changed by ") ||
          message === "Reload the saved Why before editing it.")
      )
        throw new Error(message);
      if (payload?.error?.code === "project_busy")
        throw Object.assign(new Error("VERA is busy. Try again shortly."), {
          temporary: true,
        });
      // An archived project is closed to this save, as a lost one is.
      if (payload?.error?.code === "project_archived")
        throw Object.assign(
          new Error("This project is no longer open. Pick another project."),
          { status: 403 },
        );
    }
    // VERA itself answers 504 only when the website holding the file was too
    // slow, and says so in its own JSON. A gateway's 504 page has none, and
    // means VERA could not be reached.
    const slowSite =
      response.status === 504 &&
      typeof (await readJson(response))?.error?.code === "string";
    const pdf = path.endsWith("/pdf");
    const audio = body?.kind === "audio";
    const messages = {
      401: "Connect the extension to VERA in Settings.",
      403: "You do not have permission for this action.",
      409: "This capture conflicts with an earlier save.",
      413: pdf
        ? "This PDF is over the 20 MB limit."
        : "This capture exceeds the upload size limit.",
      422: pdf
        ? "VERA couldn't open this PDF. Download it, then add the file in Research."
        : audio
          ? "VERA couldn’t import this public audio. Try again or remove its topics to save just the link."
          : "The video details are unavailable. Try again later.",
      ...(pdf && {
        400: "VERA couldn't open this PDF. Download it, then add the file in Research.",
        504: "VERA couldn't open this PDF. Download it, then add the file in Research.",
      }),
      429: "VERA is busy. Try again shortly.",
    };
    throw Object.assign(
      new Error(
        messages[response.status] ??
          "VERA could not save this request. Check the server and try again.",
      ),
      { status: response.status, ...(slowSite && { slowSite }) },
    );
  }
  return response.json().catch(() => {
    throw Object.assign(
      new Error("VERA can’t be reached. Check your connection."),
      { temporary: true },
    );
  });
}

// Scope this convenience preference to the paired server and installation key.
// Never copy the key itself into preferences, and never trust a preference as
// authorization: callers must resolve the ID in the current writable list.
export async function preferenceScope(paired) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(paired.key)),
  );
  return (
    paired.origin +
    ":" +
    Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

export async function rememberedProject(paired, list) {
  try {
    const scope = await preferenceScope(paired);
    const { lastCaptureProject } =
      await chrome.storage.local.get("lastCaptureProject");
    if (
      lastCaptureProject?.scope === scope &&
      list.some((project) => project.id === lastCaptureProject.id)
    )
      return lastCaptureProject.id;
  } catch {
    // Storage is a convenience only.
  }
  return "";
}

export async function rememberProject(paired, id) {
  if (!id) return;
  try {
    const scope = await preferenceScope(paired);
    const current = await connection();
    if (current?.origin === paired.origin && current?.key === paired.key)
      await chrome.storage.local.set({ lastCaptureProject: { scope, id } });
  } catch {
    // Do not prevent a save if preferences cannot be written.
  }
}

export async function verifiedConnection(paired) {
  const info = await gateway(paired.origin, "connection-info", {}, paired.key);
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(
      info?.accountId ?? "",
    ) ||
    typeof info.account !== "string" ||
    !Number.isFinite(Date.parse(info.expiresAt))
  )
    throw new Error("The connected account could not be verified.");
  const current = await connection();
  if (current?.origin !== paired.origin || current?.key !== paired.key)
    throw new Error("The connection changed. Try again.");
  // Preserve the last known verified identity for an expired connection.
  const updated = {
    ...paired,
    accountId: info.accountId,
    account: info.account,
    expiresAt: info.expiresAt,
  };
  // Do not rewrite the actual credential after an asynchronous response:
  // disconnect or another pairing may already have replaced it.
  const scope = await preferenceScope(paired);
  await chrome.storage.local.set({
    captureAccount: {
      scope,
      accountId: info.accountId,
      account: info.account,
      expiresAt: info.expiresAt,
    },
  });
  return updated;
}

export async function captureBinding(paired) {
  if (!paired) return null;
  const keyScope = await preferenceScope(paired);
  const { captureAccount } = await chrome.storage.local.get("captureAccount");
  return {
    origin: paired.origin,
    keyScope,
    accountId:
      paired.accountId ||
      (captureAccount?.scope === keyScope ? captureAccount.accountId : null),
  };
}

export async function sameCaptureAccount(binding, verified) {
  if (!binding) return true;
  if (binding.origin !== verified.origin) return false;
  return binding.accountId
    ? binding.accountId === verified.accountId
    : binding.keyScope === (await preferenceScope(verified));
}

// An unreachable server is not a reason to abandon a previously verified
// account. The cached identity is only a destination for durable local saves;
// all actual writes still authenticate and reauthorize on the server.
export function isTemporary(error) {
  // VERA answered: it is another website that is slow. Waiting for VERA would
  // not help, and the person can do something about it now.
  if (error?.slowSite) return false;
  return (
    error?.temporary === true ||
    error?.status === 408 ||
    error?.status === 429 ||
    (error?.status >= 500 && error?.status <= 599)
  );
}

export async function captureConnection(paired) {
  try {
    return await verifiedConnection(paired);
  } catch (error) {
    if (!isTemporary(error) && error.status !== 401) throw error;
    const scope = await preferenceScope(paired);
    const { captureAccount } = await chrome.storage.local.get("captureAccount");
    if (captureAccount?.scope !== scope || !captureAccount.accountId)
      throw error;
    const current = await connection();
    if (current?.origin !== paired.origin || current?.key !== paired.key)
      throw new Error("The connection changed. Try again.");
    return {
      ...paired,
      ...captureAccount,
      offline: true,
      expired:
        error.status === 401 ||
        Date.parse(captureAccount.expiresAt) <= Date.now(),
    };
  }
}

export async function captureProjects(paired, onCached = () => {}) {
  const scope = await preferenceScope(paired);
  try {
    if (paired.offline) throw { temporary: true };
    const list = await gateway(paired.origin, "projects", {}, paired.key);
    // No keys or cross-account lists are stored. The last list is a convenience,
    // not authorization: every queued write must be checked by VERA again.
    const current = await connection();
    if (current?.origin === paired.origin && current?.key === paired.key)
      await chrome.storage.local
        .set({ captureProjects: { scope, list } })
        .catch(() => {});
    return list;
  } catch (error) {
    if (!isTemporary(error) && error.status !== 401) throw error;
    const { captureProjects } =
      await chrome.storage.local.get("captureProjects");
    if (captureProjects?.scope !== scope) throw error;
    onCached(error);
    return captureProjects.list;
  }
}

// A fresh installation has no host permission or pairing key. Only the public
// boolean capability is requested, via exact-origin CORS with no credentials.
export async function registrationLink(
  origin = DEFAULT_VERA_ORIGIN,
  fetcher = fetch,
) {
  try {
    const address = veraOrigin(origin);
    const response = await fetcher(
      address + "/cloud-api/auth/registration-capability",
      {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      },
    );
    if (response.ok && (await response.json())?.enabled === true)
      return address + "/?account-request";
  } catch {
    // An unreachable or disabled server never exposes an Ask link.
  }
}
export async function showRegistrationLink(
  element,
  origin = DEFAULT_VERA_ORIGIN,
) {
  element.hidden = true;
  element.removeAttribute("href");
  const href = await registrationLink(origin);
  if (href) {
    element.href = href;
    element.hidden = false;
  }
}

const enrollmentKeyPattern = /^[A-Za-z0-9_-]{43}$/u;
export function enrollmentTab(value) {
  try {
    const url = new URL(value);
    const origin = veraOrigin(url.origin);
    if (url.username || url.password || url.pathname !== "/") return;
    if (
      url.search !== "?enrollment" &&
      ![
        "discord_request",
        "discord_request_waiting",
        "discord_enrollment_waiting",
        "discord_enrollment_ready",
      ].includes(url.searchParams.get("signin"))
    )
      return;
    return { origin, search: url.search };
  } catch {
    return undefined;
  }
}

export async function enrollmentCapability(origin) {
  try {
    const response = await fetch(
      veraOrigin(origin) + "/cloud-api/auth/enrollment-capability",
      {
        credentials: "omit",
        mode: "cors",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      },
    );
    return response.ok && (await response.json())?.enabled === true;
  } catch {
    return false;
  }
}

export async function pendingEnrollment() {
  await chrome.storage.local.setAccessLevel({
    accessLevel: "TRUSTED_CONTEXTS",
  });
  const { enrollment } = await chrome.storage.local.get("enrollment");
  if (!enrollmentKeyPattern.test(enrollment?.key ?? "")) return undefined;
  try {
    if (veraOrigin(enrollment.origin) === enrollment.origin) return enrollment;
  } catch {}
}

export async function clearEnrollment(expected) {
  const current = await pendingEnrollment();
  if (current?.key !== expected?.key || current?.origin !== expected?.origin)
    return;
  await chrome.storage.local.remove("enrollment");
}

export async function enrollmentStatus(scope) {
  try {
    const result = await gateway(scope.origin, "enrollment-status", {
      key: scope.key,
    });
    const current = await pendingEnrollment();
    if (current?.key !== scope.key || current?.origin !== scope.origin)
      return "unavailable";
    if (!["pending", "waiting", "ready", "unavailable"].includes(result?.state))
      throw new Error("Enrollment status could not be verified.");
    return result.state;
  } catch (error) {
    if ([403, 404].includes(error.status)) return "unavailable";
    throw error;
  }
}

export async function cancelEnrollment(scope) {
  try {
    await gateway(scope.origin, "enrollment-cancel", { key: scope.key });
  } catch {}
  await clearEnrollment(scope);
}

/** A fresh install has no permission to read tabs. An invitation URL pasted
 * by the person is explicit input, not a browser-history or tab discovery.
 * The fragment remains a browser-only invitation secret. */
export function installationInvitation(value) {
  try {
    const url = new URL(value.trim());
    const target = enrollmentTab(url.href);
    if (
      !target ||
      url.search !== "?enrollment" ||
      !enrollmentKeyPattern.test(url.hash.slice(1))
    )
      return;
    return { ...target, href: url.href };
  } catch {
    return undefined;
  }
}

async function permitInvitation(target) {
  const url = new URL(target.origin);
  if (
    !(await chrome.permissions.request({
      origins: [url.protocol + "//" + url.hostname + "/*"],
    }))
  )
    throw new Error("Permission to contact this VERA server is required.");
  if (await connection())
    throw new Error("Disconnect your existing VERA connection first.");
  if (await pendingEnrollment())
    throw new Error("Finish or cancel the existing enrollment first.");
  if (!(await enrollmentCapability(target.origin)))
    throw new Error("The VERA invitation is no longer available.");
}

/** Explicit fresh-install continuation; no preexisting invitation tab needed.
 * Permission is requested before any network access or opening the link.
 * The normal toolbar flow uses the same receipt-bound handoff. */
export async function beginInstalledInvitation(value) {
  const target = installationInvitation(value);
  if (!target) throw new Error("Paste the original VERA invitation link.");
  await permitInvitation(target);
  const tab = await chrome.tabs.create({ url: target.href, active: true });
  if (!Number.isInteger(tab.id)) throw new Error("Open your invitation again.");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const current = await chrome.tabs.get(tab.id);
    const page = enrollmentTab(current.url);
    if (
      !current.active ||
      (current.url && !page && current.status === "complete")
    )
      break;
    if (
      page?.origin === target.origin &&
      page.search === target.search &&
      current.status === "complete"
    )
      return handoffInvitation(target, tab.id);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("Open your invitation again.");
}

/** Only an explicit user gesture can request this origin's permission.
 * The raw status key stays in extension storage; the page receives only a
 * one-use handoff and must independently prove its own enrollment. */
export async function beginInvitation(tab) {
  const target = enrollmentTab(tab?.url);
  if (!target || !Number.isInteger(tab.id))
    throw new Error("Open your VERA invitation first.");
  await permitInvitation(target);
  const active = await chrome.tabs.get(tab.id);
  if (active.url !== tab.url || !active.active)
    throw new Error("The VERA invitation is no longer available.");
  return handoffInvitation(target, tab.id);
}

async function handoffInvitation(target, tabId) {
  if ((await connection()) || (await pendingEnrollment()))
    throw new Error("Finish or cancel the existing connection first.");
  const key = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const { handoff } = await gateway(target.origin, "enrollment-start", {
    digest,
  });
  if (!enrollmentKeyPattern.test(handoff ?? ""))
    throw new Error("The invitation handoff could not be verified.");
  const scope = { origin: target.origin, key, tabId };
  await chrome.storage.local.set({ enrollment: scope });
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [target.origin, target.search, handoff],
      func: (origin, search, handoff) => {
        if (
          location.origin !== origin ||
          location.pathname !== "/" ||
          location.search !== search ||
          window.top !== window.self
        )
          return false;
        return new Promise((resolve) => {
          const finish = (accepted) => {
            clearTimeout(timer);
            clearInterval(retry);
            window.removeEventListener("message", receive);
            resolve(accepted);
          };
          const receive = (event) => {
            if (
              event.source === window &&
              event.origin === origin &&
              event.data?.type === "vera.extension.enrollment.received" &&
              event.data.handoff === handoff
            )
              finish(true);
          };
          const timer = setTimeout(() => finish(false), 8000);
          window.addEventListener("message", receive);
          const send = () =>
            window.postMessage(
              { type: "vera.extension.enrollment", handoff },
              origin,
            );
          const retry = setInterval(send, 300);
          send();
        });
      },
    });
    if (result?.result !== true) throw new Error("Open your invitation again.");
  } catch (error) {
    await cancelEnrollment(scope);
    throw error;
  }
  return scope;
}

import {
  connection,
  gateway,
  rememberedProject,
  rememberProject,
  verifiedConnection,
  captureConnection,
  captureProjects,
  isTemporary,
  captureBinding,
  sameCaptureAccount,
} from "./connect.js";
import { saves } from "./src/offline-saves.mjs";

const byId = (id) => document.getElementById(id);
const names = {
  quote: "Log quote",
  page: "Save page",
  still: "Save still",
  audio: "Save audio",
  youtube: "Save video",
  pdf: "Save PDF",
};
const status = byId("status");
const projects = byId("project");
const reason = byId("reason");
const note = byId("note");
const time = byId("time");
const timeText = byId("time-text");
const wholeVideo = byId("whole-video");
const requestId = location.hash.slice(1);
let draft;
let paired;
let boundAccount;
let busy = false;
let readyToSave = false;
let complete = false;
let writeRequestId = requestId;
let attemptedIntent;
let sampledPlayheadMs;
let timeProbeAttempted = false;
let timeProbePromise;
let timeModeGeneration = 0;
let adShown = false;
let watchingForAds = false;
let closing = false;
let activeProjectId = "";
let reasonRevision = 0;
const reasonDrafts = new Map();
const reasonDirty = new Map();
const reasonVersions = new Map();
const existingSources = new Map();
const reasonConflicts = new Set();
let reviewedWhy;
const intentRequestIds = new Map();
const noteDrafts = new Map();
// What was typed for a project that then closed, for the one picked instead.
let carried;
let prefillGeneration = 0;
// The whole page, saved after the quick picture when it is switched on (#905).
let wholePage;
const formFields = [
  "speaker",
  "speaker-title",
  "topics",
  "notes",
  "still-credit",
];
const formKey = "vera.capture.form:" + requestId;
let keepalive;
let released = false;
let restoredProjectId = "";
let restoredForm = false;

// Session storage belongs to this confirmation tab, not the browser profile.
// Keep only form text and retry IDs here; never copy captured pictures or keys.
function persistForm() {
  if (!draft || draft.kind === "youtube" || released) return;
  try {
    sessionStorage.setItem(
      formKey,
      JSON.stringify({
        projectId: projects.value,
        boundAccount,
        fields: Object.fromEntries(
          formFields.map((id) => [id, byId(id).value]),
        ),
        attemptedIntent,
        intentRequestIds: [...intentRequestIds],
      }),
    );
  } catch {
    // A storage failure must not prevent saving the capture in this window.
  }
}

function restoreForm() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(formKey) || "null");
    if (!saved) return "";
    restoredForm = true;
    if (saved.boundAccount) boundAccount = saved.boundAccount;
    for (const id of formFields) {
      if (typeof saved.fields?.[id] === "string")
        byId(id).value = saved.fields[id];
    }
    if (typeof saved.attemptedIntent === "string")
      attemptedIntent = saved.attemptedIntent;
    for (const [intent, id] of saved.intentRequestIds ?? []) {
      if (typeof intent === "string" && typeof id === "string")
        intentRequestIds.set(intent, id);
    }
    return typeof saved.projectId === "string" ? saved.projectId : "";
  } catch {
    return "";
  }
}

function clearForm() {
  released = true;
  clearInterval(keepalive);
  try {
    sessionStorage.removeItem(formKey);
  } catch {
    /* Best effort. */
  }
}

// MV3 workers can suspend after 30 seconds. While the short-lived capture is
// open, keep its in-memory record alive without extending its original expiry.
function keepCaptureAlive() {
  keepalive = setInterval(async () => {
    try {
      if (
        (await chrome.runtime.sendMessage({
          type: "vera.capture.keepalive",
          requestId,
        })) === false
      )
        clearForm();
    } catch {
      // A transient messaging failure should not discard the form.
    }
  }, 15_000);
}

async function releaseCapture() {
  clearForm();
  try {
    await chrome.runtime.sendMessage({
      type: "vera.capture.discard",
      requestId,
    });
  } catch {
    // The worker also clears the record on tab close or expiry.
  }
}

for (const id of formFields) byId(id).oninput = persistForm;
// Selections are names rather than IDs. The server resolves normalized names
// atomically in the destination project when saving the item.
const topicKey = (value) =>
  value.trim().normalize("NFKC").toLocaleLowerCase("en-US");
let recentTopics = [],
  searchTopics = [],
  topicGeneration = 0,
  sourceTopicGeneration = 0,
  activeTopicProject = "";
const sourceTopicDrafts = new Map();
const sourceTopicPrefilled = new Set();
const sourceTopicKind = () => ["youtube", "page", "pdf"].includes(draft?.kind);

function setSourceTopicProject(projectId, restored = false) {
  if (!sourceTopicKind()) return;
  if (activeTopicProject)
    sourceTopicDrafts.set(activeTopicProject, selectedTopics());
  if (restored && projectId && !sourceTopicDrafts.has(projectId))
    sourceTopicDrafts.set(projectId, selectedTopics());
  activeTopicProject = projectId;
  sourceTopicGeneration++;
  byId("topics").value = JSON.stringify(sourceTopicDrafts.get(projectId) ?? []);
}

function applySourceTopics(projectId, names) {
  if (activeTopicProject !== projectId || sourceTopicPrefilled.has(projectId))
    return;
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
    names = [];
  const selected = new Map(
    selectedTopics().map((name) => [topicKey(name), name]),
  );
  for (const name of names) {
    if (!selected.has(topicKey(name))) selected.set(topicKey(name), name);
  }
  sourceTopicPrefilled.add(projectId);
  byId("topics").value = JSON.stringify([...selected.values()]);
  persistForm();
  renderTopics();
}

async function prefillCaptureTopics(projectId) {
  if (!projectId || !paired || !draft || !["page", "pdf"].includes(draft.kind))
    return;
  if (sourceTopicPrefilled.has(projectId) || paired.offline) return;
  const generation = ++sourceTopicGeneration;
  const connectionAtStart = paired;
  try {
    const result = await gateway(
      paired.origin,
      "projects/" + encodeURIComponent(projectId) + "/capture-source",
      { kind: draft.kind, url: draft.url },
      paired.key,
    );
    if (
      generation !== sourceTopicGeneration ||
      projects.value !== projectId ||
      paired !== connectionAtStart ||
      complete
    )
      return;
    applySourceTopics(projectId, result?.topics);
  } catch (error) {
    if (generation !== sourceTopicGeneration || complete || isTemporary(error))
      return;
    status.textContent =
      "Could not load saved topics. Refresh projects to try again. Saving adds topics without removing existing ones.";
    byId("retry").hidden = false;
  }
}
function selectedTopics() {
  try {
    const parsed = JSON.parse(byId("topics").value || "[]");
    if (Array.isArray(parsed))
      return parsed.filter((value) => typeof value === "string");
  } catch {
    // Retained forms from the old confirmation used comma-separated values.
    return byId("topics")
      .value.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return [];
}
function chooseTopic(name, toggle = false) {
  const names = selectedTopics();
  const key = topicKey(name);
  const matching = names.findIndex((value) => topicKey(value) === key);
  if (matching >= 0 && toggle) names.splice(matching, 1);
  else if (matching < 0 && names.length < 50) names.push(name);
  byId("topics").value = names.length ? JSON.stringify(names) : "";
  persistForm();
  renderTopics();
}
function renderTopics() {
  const selected = selectedTopics();
  function fill(id, names) {
    const root = byId(id);
    root.replaceChildren();
    const seen = new Set();
    for (const name of names) {
      if (seen.has(topicKey(name))) continue;
      seen.add(topicKey(name));
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.setAttribute(
        "aria-pressed",
        String(selected.some((value) => topicKey(value) === topicKey(name))),
      );
      button.onclick = () => chooseTopic(name, true);
      root.append(button);
    }
  }
  fill("topic-buttons", [...recentTopics, ...selected]);
  fill("topic-results", searchTopics);
  const value = byId("topic-search").value.trim();
  const existing = [...recentTopics, ...searchTopics, ...selected].find(
    (name) => topicKey(name) === topicKey(value),
  );
  byId("add-topic").textContent = existing ? "Use " + existing : "Add topic";
  byId("add-topic").disabled =
    !value ||
    value.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    (!existing && selected.length >= 50);
}
async function lookupTopics(search = "") {
  const generation = ++topicGeneration;
  const projectId = projects.value;
  const connectionAtStart = paired;
  if (!draft || !projectId || !paired) return;
  byId("add-topic").disabled = true;
  if (paired.offline) {
    renderTopics();
    return;
  }
  try {
    const names = await gateway(
      paired.origin,
      "projects/" + encodeURIComponent(projectId) + "/capture-topics",
      { search },
      paired.key,
    );
    if (
      generation !== topicGeneration ||
      projects.value !== projectId ||
      paired !== connectionAtStart ||
      complete
    )
      return;
    if (
      !Array.isArray(names) ||
      !names.every((name) => typeof name === "string")
    )
      throw new Error("Topics unavailable");
    if (search) searchTopics = names;
    else recentTopics = names.slice(0, 4);
    byId("topic-status").textContent = "";
    renderTopics();
  } catch (error) {
    if (generation !== topicGeneration) return;
    if (isTemporary(error)) {
      renderTopics();
      return;
    }
    byId("topic-status").textContent = "Could not load topics. Try again.";
    byId("add-topic").disabled = true;
  }
}
function resetTopicSearch() {
  recentTopics = [];
  searchTopics = [];
  byId("topic-search").value = "";
  byId("topic-search-panel").hidden = true;
  byId("topic-status").textContent = "";
  if (draft) renderTopics();
  void lookupTopics();
}
byId("more-topics").onclick = () => {
  byId("topic-search-panel").hidden = false;
  byId("topic-search").focus();
};
byId("topic-search").oninput = () => {
  searchTopics = [];
  renderTopics();
  byId("add-topic").disabled = true;
  void lookupTopics(byId("topic-search").value.trim());
};
byId("add-topic").onclick = () => {
  if (byId("add-topic").disabled) return;
  const value = byId("topic-search").value.trim();
  const existing = [...recentTopics, ...searchTopics, ...selectedTopics()].find(
    (name) => topicKey(name) === topicKey(value),
  );
  chooseTopic(existing || value);
  byId("topic-search").value = "";
  searchTopics = [];
  renderTopics();
};
byId("cancel").onclick = async () => {
  if (complete && wholePage && !(await wholePage.keepPart())) return;
  closing = true;
  await releaseCapture();
  window.close();
};
byId("settings").onclick = () => chrome.runtime.openOptionsPage();

byId("view-pictures").onclick = () => {
  byId("capture-form").hidden = true;
  byId("picture-view").hidden = false;
  byId("submit").disabled = true;
  byId("back-pictures").focus();
};
byId("back-pictures").onclick = () => {
  byId("capture-form").hidden = false;
  byId("picture-view").hidden = true;
  byId("submit").disabled = complete || !projects.value;
  byId("view-pictures").focus();
};
function picture(title, src) {
  const figure = document.createElement("figure");
  const caption = document.createElement("figcaption");
  caption.textContent = title;
  const img = document.createElement("img");
  img.alt = title;
  img.src = src;
  figure.append(img, caption);
  byId("images").append(figure);
}

function formatTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

// Only the acknowledged project/source pair may become a navigation target.
function verifiedSourceLink(receipt, projectId, origin) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
  if (!uuid.test(projectId) || !uuid.test(receipt?.sourceId ?? "")) return;
  const expected = new URL("/", origin);
  expected.search = new URLSearchParams({
    projectId,
    sourceId: receipt.sourceId,
  });
  if (receipt.sourcePath !== undefined) {
    try {
      const actual = new URL(receipt.sourcePath, origin);
      if (actual.href !== expected.href) return;
    } catch {
      return;
    }
  }
  return expected.href;
}

function freshRequestId() {
  return globalThis.crypto?.randomUUID?.() ?? requestId;
}

function syncYouTubeSubmit() {
  if (draft?.kind !== "youtube") return;
  reason.disabled = !projects.value || !reasonVersions.has(projects.value);
  byId("why-review").hidden =
    time.checked || !reasonConflicts.has(projects.value);
  note.disabled = !projects.value;
  byId("submit").disabled =
    !projects.value ||
    (time.checked
      ? !Number.isSafeInteger(sampledPlayheadMs)
      : !reasonVersions.has(projects.value) ||
        reasonConflicts.has(projects.value));
}

function youtubeMode(isMoment) {
  if (!draft || draft.kind !== "youtube") return;
  wholeVideo.checked = !isMoment;
  byId("video-reason").hidden = isMoment;
  byId("moment-note-field").hidden = !isMoment;
  byId("source-topic-hint").hidden = isMoment;
  byId("submit").textContent = isMoment
    ? "Save moment at " + formatTime(sampledPlayheadMs)
    : "Save video";
  syncYouTubeSubmit();
}

function rememberProjectDraft() {
  if (!activeProjectId || !draft || draft.kind !== "youtube") return;
  reasonDrafts.set(activeProjectId, reason.value);
  noteDrafts.set(activeProjectId, note.value);
}

function setProjectDraft(projectId) {
  reviewedWhy = undefined;
  byId("why-accept").hidden = true;
  byId("why-saved").textContent = "";
  byId("existing-source").hidden = !existingSources.get(projectId);
  activeProjectId = projectId;
  reason.value = reasonDrafts.get(projectId) ?? "";
  note.value = noteDrafts.get(projectId) ?? "";
  reasonRevision++;
}

async function prefillYouTubeReason(projectId) {
  if (!projectId || !draft || draft.kind !== "youtube") return;
  const generation = ++prefillGeneration;
  const revision = reasonRevision;
  if (reasonDirty.get(projectId)) return;
  reasonVersions.delete(projectId);
  if (paired.offline) {
    reasonVersions.set(projectId, 0);
    syncYouTubeSubmit();
    return;
  }
  syncYouTubeSubmit();
  try {
    const result = await gateway(
      paired.origin,
      "projects/" + encodeURIComponent(projectId) + "/youtube-source",
      { url: draft.url, reasonScope: "author" },
      paired.key,
    );
    if (
      complete ||
      generation !== prefillGeneration ||
      projects.value !== projectId
    )
      return;
    // A Why edit is not a topic edit. Apply the independently additive topics
    // even when the delayed Why response can no longer replace the draft.
    applySourceTopics(projectId, result?.topics);
    if (reasonRevision !== revision || reasonDirty.get(projectId)) return;
    if (
      !Number.isSafeInteger(result?.reasonVersion) ||
      result.reasonVersion < 0
    )
      throw new Error("The saved Why revision is unavailable.");
    reasonVersions.set(projectId, result.reasonVersion);
    existingSources.set(projectId, result.sourceId);
    byId("existing-source").hidden = !result.sourceId;
    const text =
      typeof result?.reason?.text === "string" ? result.reason.text : "";
    reasonDrafts.set(projectId, text);
    reason.value = text;
    reasonRevision++;
    if (carried?.reason) {
      if (text) {
        status.textContent =
          "This project already has your Why. You typed: " + carried.reason;
      } else {
        reason.value = carried.reason;
        reason.oninput();
      }
      carried.reason = "";
    }
  } catch (error) {
    if (
      !complete &&
      generation === prefillGeneration &&
      projects.value === projectId &&
      reasonRevision === revision &&
      !reasonDirty.get(projectId)
    ) {
      if (isTemporary(error)) {
        reasonVersions.set(projectId, 0);
        return;
      }
      status.textContent =
        (error instanceof Error ? error.message : "") +
        " Refresh projects to try again before editing Why.";
      byId("retry").hidden = false;
    }
  } finally {
    if (!complete) syncYouTubeSubmit();
  }
}

/** Turns Moment off with the reason while an ad plays, and on again after. */
function showAd(playing) {
  if (playing === adShown) return;
  adShown = playing;
  time.disabled = playing;
  timeText.textContent = playing
    ? "Moment unavailable while an ad is playing."
    : "Moment";
  if (playing) {
    time.checked = false;
    youtubeMode(false);
  }
}

/** Watches for ads until the time is read or the window closes. */
async function watchForAds() {
  if (watchingForAds) return;
  watchingForAds = true;
  const watching = () =>
    draft?.kind === "youtube" && !complete && !closing && !timeProbeAttempted;
  while (watching()) {
    let ad = false;
    try {
      const answer = await chrome.runtime.sendMessage({
        type: "vera.capture.youtube-ad",
        requestId,
      });
      ad = answer?.adPlaying === true;
    } catch {
      // Choosing Moment explains what is wrong.
    }
    if (!watching()) break;
    // Reading the time gives its own answer, and a save keeps what it started.
    if (!timeProbePromise && !busy) showAd(ad);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  watchingForAds = false;
}

async function probeYouTubeTime() {
  if (timeProbeAttempted) {
    if (Number.isSafeInteger(sampledPlayheadMs)) youtubeMode(true);
    return;
  }
  if (timeProbePromise) return timeProbePromise;
  const generation = ++timeModeGeneration;
  adShown = false;
  time.disabled = true;
  timeText.textContent = "Reading current time…";
  syncYouTubeSubmit();
  timeProbePromise = (async () => {
    let result;
    try {
      result = await chrome.runtime.sendMessage({
        type: "vera.capture.youtube-playhead",
        requestId,
      });
    } catch {
      result = {
        ok: false,
        error:
          "Time unavailable. Reopen the capture once the source video can be verified.",
      };
    }
    timeProbePromise = undefined;
    if (result?.adPlaying) {
      showAd(true);
      void watchForAds();
      return;
    }
    timeProbeAttempted = true;
    const playheadMs = result?.ok ? result.playheadMs : undefined;
    if (Number.isSafeInteger(playheadMs) && playheadMs >= 0) {
      sampledPlayheadMs = playheadMs;
      time.disabled = false;
      timeText.textContent = "Moment at " + formatTime(playheadMs);
      if (time.checked && generation === timeModeGeneration) youtubeMode(true);
      return;
    }
    sampledPlayheadMs = undefined;
    time.checked = false;
    time.disabled = true;
    timeText.textContent =
      result?.error ||
      "Time unavailable. Reopen the capture once the source video can be verified.";
    youtubeMode(false);
  })();
  return timeProbePromise;
}

time.onchange = () => {
  timeModeGeneration++;
  if (time.checked) return probeYouTubeTime();
  if (Number.isSafeInteger(sampledPlayheadMs)) youtubeMode(false);
  return undefined;
};
wholeVideo.onchange = () => {
  time.checked = false;
  return time.onchange();
};
reason.oninput = () => {
  reasonRevision++;
  if (activeProjectId) {
    reasonDrafts.set(activeProjectId, reason.value);
    reasonDirty.set(activeProjectId, true);
    syncYouTubeSubmit();
  }
};
note.oninput = () => {
  if (activeProjectId) noteDrafts.set(activeProjectId, note.value);
};
projects.onchange = () => {
  if (paired && projects.value) void rememberProject(paired, projects.value);
  setSourceTopicProject(projects.value);
  if (draft?.kind !== "youtube") {
    byId("submit").disabled = !projects.value;
    persistForm();
    resetTopicSearch();
    void prefillCaptureTopics(projects.value);
    return;
  }
  resetTopicSearch();
  rememberProjectDraft();
  setProjectDraft(projects.value);
  if (carried?.note && projects.value && !note.value) {
    note.value = carried.note;
    note.oninput();
    carried.note = "";
  }
  syncYouTubeSubmit();
  void prefillYouTubeReason(projects.value);
};

async function load() {
  prefillGeneration++;
  readyToSave = false;
  byId("fields").disabled = true;
  byId("submit").disabled = true;
  projects.disabled = true;
  let previousProject = projects.value || activeProjectId || restoredProjectId;
  const previousReason = reason.value;
  const previousNote = note.value;
  try {
    if (!draft) {
      draft = await chrome.runtime.sendMessage({
        type: "vera.capture.read",
        requestId,
      });
      if (
        !draft ||
        draft.requestId !== requestId ||
        !Object.hasOwn(names, draft.kind)
      ) {
        draft = undefined;
        clearForm();
        throw new Error(
          "This capture expired. Return to the source and capture it again.",
        );
      }
      boundAccount = draft.captureBinding;
      delete draft.captureBinding;
      if (draft.kind !== "youtube") {
        previousProject = restoredProjectId = restoreForm();
        keepCaptureAlive();
      }
      delete draft.captureWarnings;
      const { longPage } = draft;
      delete draft.longPage;
      if (longPage) {
        const { WholePage } = await import("./src/whole-page.mjs");
        wholePage = new WholePage(document, longPage);
        wholePage.capture();
      }
      writeRequestId = draft.requestId;
      byId("heading").textContent = byId("submit").textContent =
        names[draft.kind];
      byId("source").textContent =
        (draft.metadata?.title ||
          draft.title ||
          (draft.kind === "audio"
            ? new URL(draft.url).pathname.split("/").pop()
            : "") ||
          "") +
        " · " +
        new URL(draft.url).hostname;
      if (draft.kind === "youtube") {
        byId("video-reason").hidden = false;
        byId("time-label").hidden = false;
        time.checked = false;
        time.disabled = false;
        timeText.textContent = "Moment";
        youtubeMode(false);
        if (draft.initialMoment) {
          time.checked = true;
          void probeYouTubeTime();
        } else void watchForAds();
      }
      byId("topic-fields").hidden = false;
      if (draft.kind !== "youtube")
        byId("source-topic-hint").hidden = !sourceTopicKind();
      if (draft.kind === "quote") {
        byId("quote-fields").hidden = false;
        byId("excerpt").hidden = false;
        byId("excerpt").textContent = draft.quote.text;
      }
      if (draft.kind === "quote" || draft.kind === "page") {
        byId("picture-row").hidden = false;
        byId("view-pictures").hidden =
          draft.kind !== "quote" || (!draft.top && !draft.passage);
        const missing = [];
        for (const [key, label] of [
          ["top", "Top of article"],
          ["passage", "Passage view"],
        ]) {
          if (draft[key])
            picture(label, "data:image/png;base64," + draft[key].data);
          else if (key === "top" || draft.kind === "quote") missing.push(label);
        }
        if (draft.kind === "quote" && !draft.quote.highlight)
          missing.push("Highlight position");
        if (missing.length)
          byId("capture-warning").textContent =
            "Unavailable in this capture: " +
            missing.join(", ") +
            ". You can still save the text.";
        else if (!wholePage)
          byId("capture-warning").textContent = "✓ Page pictures captured";
        if (missing.length) byId("capture-warning").classList?.add("warning");
      }
      if (draft.kind === "still") {
        byId("still-credit-field").hidden = false;
        if (!restoredForm) byId("still-credit").value = draft.credit || "";
        byId("picture-view").hidden = false;
        byId("back-pictures").hidden = true;
        picture(
          "Kept image",
          "data:" + draft.mimeType + ";base64," + draft.data,
        );
      }
    }
    const connected = await connection();
    if (!connected)
      throw new Error(
        "Connect Chrome to VERA again. Your capture and notes are kept.",
      );
    const verified = await captureConnection(connected);
    if (!(await sameCaptureAccount(boundAccount, verified)))
      throw new Error(
        "This capture belongs to a different account. Connect to the original account.",
      );
    // A formerly unpaired capture is now bound to the first verified account.
    boundAccount = await captureBinding(verified);
    paired = verified;
    const list = await captureProjects(paired, (error) => {
      paired.offline = true;
      if (error.status === 401) paired.expired = true;
    });
    projects.replaceChildren(new Option("Choose a project", ""));
    for (const project of list)
      projects.add(new Option(project.name, project.id));
    if (!list.length) throw new Error("Your account has no writable projects.");
    const preferred = list.some((project) => project.id === previousProject)
      ? previousProject
      : previousProject
        ? ""
        : (await rememberedProject(paired, list)) ||
          (list.length === 1 ? list[0].id : "");
    const restoredTopics =
      restoredProjectId === preferred && Boolean(restoredProjectId);
    restoredProjectId = "";
    projects.value = preferred;
    setSourceTopicProject(preferred, restoredTopics);
    if (draft.kind === "youtube") {
      setProjectDraft(preferred);
      if (previousProject === preferred && previousReason)
        reason.value = previousReason;
      if (previousProject === preferred && previousNote)
        note.value = previousNote;
    }
    persistForm();
    readyToSave = true;
    byId("fields").disabled = false;
    projects.disabled = false;
    byId("submit").disabled = !preferred;
    byId("retry").hidden = true;
    status.textContent = paired.expired
      ? "Connect to VERA to send your saves."
      : "Connected";
    if (paired.expired) byId("settings").textContent = "Connect…";
    projects.focus();
    syncYouTubeSubmit();
    void prefillYouTubeReason(preferred);
    resetTopicSearch();
    void prefillCaptureTopics(preferred);
  } catch (error) {
    status.textContent = error.message;
    byId("retry").hidden = false;
    if (error.status === 401 || !paired)
      byId("settings").textContent = "Connect…";
  }
}

byId("why-reload").onclick = async () => {
  const projectId = projects.value;
  if (busy || !reasonConflicts.has(projectId)) return;
  reviewedWhy = undefined;
  const generation = ++prefillGeneration;
  byId("why-accept").hidden = true;
  try {
    const latest = await gateway(
      paired.origin,
      "projects/" + encodeURIComponent(projectId) + "/youtube-source",
      { url: draft.url, reasonScope: "author" },
      paired.key,
    );
    if (
      projects.value !== projectId ||
      generation !== prefillGeneration ||
      complete ||
      !reasonConflicts.has(projectId)
    )
      return;
    if (
      !Number.isSafeInteger(latest?.reasonVersion) ||
      latest.reasonVersion < 0
    )
      throw new Error("Saved Why revision unavailable.");
    reviewedWhy = { projectId, version: latest.reasonVersion };
    byId("why-saved").textContent =
      "Your saved Why: " + (latest.reason?.text || "(empty)");
    byId("why-accept").hidden = false;
  } catch (error) {
    if (
      !complete &&
      projects.value === projectId &&
      generation === prefillGeneration
    )
      status.textContent = error.message;
  }
};
byId("why-accept").onclick = () => {
  if (busy || reviewedWhy?.projectId !== projects.value) return;
  reasonVersions.set(projects.value, reviewedWhy.version);
  reasonConflicts.delete(projects.value);
  reviewedWhy = undefined;
  byId("why-accept").hidden = true;
  status.textContent =
    "Your Why draft is retained. Save to apply it to the reviewed version.";
  syncYouTubeSubmit();
};
byId("retry").onclick = () => void load();
byId("save").onsubmit = async (event) => {
  event.preventDefault();
  if (
    busy ||
    complete ||
    !draft ||
    !paired ||
    !projects.value ||
    byId("fields").disabled
  )
    return;
  busy = true;
  byId("fields").disabled = true;
  byId("submit").disabled = true;
  projects.disabled = true;
  const projectId = projects.value;
  const projectName = projects.selectedOptions[0].text;
  byId("retry").hidden = true;
  byId("cancel").disabled = true;
  status.textContent = "Saving to " + projectName + "…";
  try {
    const current = await connection();
    if (
      !current ||
      current.origin !== paired.origin ||
      current.key !== paired.key
    )
      throw new Error(
        "The connection changed. Reopen the capture before saving.",
      );
    let body = draft;
    if (draft.kind === "youtube") {
      const details = time.checked
        ? {
            kind: "moment",
            timecodeMs: sampledPlayheadMs,
            note: note.value.trim(),
          }
        : {
            kind: "author-reason",
            ...(reasonDirty.get(projectId) && {
              reason: reason.value.trim(),
              expectedReasonVersion: reasonVersions.get(projectId),
            }),
          };
      if (
        details.kind === "moment" &&
        (!Number.isSafeInteger(details.timecodeMs) || details.timecodeMs < 0)
      ) {
        time.checked = false;
        youtubeMode(false);
        throw new Error(
          "Time unavailable. Save the video without a timecode, or try again from the source tab.",
        );
      }
      if (
        details.kind === "author-reason" &&
        (!reasonVersions.has(projectId) || reasonConflicts.has(projectId))
      )
        throw new Error(
          "The saved Why is not loaded yet. Retry the lookup before editing.",
        );
      if (selectedTopics().length) details.topics = selectedTopics();
      const intent = JSON.stringify({ projectId, url: draft.url, details });
      if (!intentRequestIds.has(intent))
        intentRequestIds.set(
          intent,
          attemptedIntent === undefined ? writeRequestId : freshRequestId(),
        );
      writeRequestId = intentRequestIds.get(intent);
      attemptedIntent = intent;
      body = {
        kind: "youtube",
        requestId: writeRequestId,
        url: draft.url,
        youtubeDetails: details,
      };
    }
    if (draft.kind === "quote") {
      const speaker = byId("speaker").value.trim(),
        speakerTitle = byId("speaker-title").value.trim();
      body = {
        ...draft,
        quote: {
          ...draft.quote,
          ...(speaker && { speaker }),
          ...(speakerTitle && { speakerTitle }),
        },
        topics: selectedTopics(),
        notes: byId("notes").value,
      };
    }
    if (
      ["audio", "page", "pdf"].includes(draft.kind) &&
      selectedTopics().length
    )
      body = { ...draft, topics: selectedTopics() };
    if (draft.kind === "still") {
      body = {
        ...draft,
        topics: selectedTopics(),
        credit: byId("still-credit").value.trim() || undefined,
      };
    }
    if (draft.kind !== "youtube") {
      // All other capture data is immutable for this confirmation request.
      // Use only the editable values so retry IDs fit in tab session storage.
      const intent = JSON.stringify({
        projectId,
        speaker: body.quote?.speaker,
        speakerTitle: body.quote?.speakerTitle,
        topics: body.topics,
        notes: body.notes,
        credit: body.credit,
      });
      if (!intentRequestIds.has(intent))
        intentRequestIds.set(
          intent,
          attemptedIntent === undefined ? writeRequestId : freshRequestId(),
        );
      attemptedIntent = intent;
      body = { ...body, requestId: intentRequestIds.get(intent) };
      persistForm();
    }
    const receipt = await saves.submit(
      paired,
      projectId,
      projectName,
      draft.kind === "pdf"
        ? {
            url: body.url,
            requestId: body.requestId,
            ...(body.topics?.length ? { topics: body.topics } : {}),
          }
        : body,
      draft.kind,
      Boolean(wholePage),
    );
    if (receipt.queued) {
      await rememberProject(paired, projectId);
      // The durable request owns the capture now, not this window. The same
      // ordinary finish is used when VERA simply cannot be reached.
      const action =
        draft.kind === "youtube"
          ? body.youtubeDetails.kind === "moment"
            ? "Moment saved"
            : "Video saved"
          : "Saved";
      status.textContent =
        draft.kind === "youtube"
          ? action + " in " + projectName + "."
          : "Saved to " + projectName + ".";
      if (receipt.problem === "connection")
        status.textContent = "Connect to VERA to send your saved capture.";
      else if (receipt.problem === "project")
        status.textContent =
          "This project is no longer open to you. Choose another in Settings.";
      else if (receipt.problem === "picture")
        status.textContent =
          "The picture could not be kept. Its words are kept in Settings.";
      else if (receipt.problem)
        status.textContent = "Your save is kept. Open Settings to review it.";
      const needsAction = Boolean(receipt.problem);
      complete = true;
      await releaseCapture();
      byId("cancel").textContent = "Close";
      byId("settings").hidden = !needsAction;
      if (receipt.problem === "connection")
        byId("settings").textContent = "Connect…";
      byId("cancel").focus();
      if (wholePage)
        wholePage.attach({
          ...paired,
          projectId,
          captureId: body.requestId,
          parentIntent: receipt.parentIntent,
        });
      if (!needsAction && body.kind !== "youtube") {
        if (wholePage) wholePage.whenSaved(() => window.close());
        else setTimeout(() => window.close(), 900);
      }
      draft = undefined;
      return;
    }
    await rememberProject(paired, projectId);
    if (!receipt.missingPictures?.length) await releaseCapture();
    const reused = receipt.sourceDisposition === "reused";
    const link = byId("open-source");
    const href = verifiedSourceLink(receipt, projectId, paired.origin);
    if (href) {
      link.href = href;
      link.hidden = false;
      if (body.kind === "youtube") {
        // Let the verified target=_blank navigation happen before closing.
        link.onclick = () => {
          setTimeout(() => window.close(), 0);
        };
      }
    }
    if (draft.kind === "youtube") {
      const action =
        body.youtubeDetails.kind === "moment" ? "Moment saved" : "Video saved";
      const stateMessage =
        receipt.status === "ready_for_review"
          ? "The transcript is ready for review."
          : receipt.status === "queued"
            ? "The video is in the transcription queue."
            : receipt.status === "needs_language_confirmation"
              ? "Open Research and confirm the spoken language before transcription can continue."
              : ["blocked", "canceled"].includes(receipt.status)
                ? "Open the batch in Research to check its status."
                : "Transcription is in progress.";
      status.textContent =
        (reused ? "Already in this project — " : "") +
        action +
        " in " +
        projectName +
        ". " +
        stateMessage;
      if (body.youtubeDetails.kind === "author-reason") {
        reasonDrafts.set(projectId, reason.value);
        reasonDirty.set(projectId, false);
      }
    } else if (draft.kind === "pdf" && reused) {
      status.textContent = "Already in this project.";
    } else if (receipt.missingPictures?.length) {
      status.textContent =
        "Saved to " +
        projectName +
        ". Still missing: " +
        receipt.missingPictures.join(", ") +
        ". Try again from the same page.";
      byId("repair-pictures").hidden = false;
      repairTarget = {
        captureId: receipt.captureId,
        projectId,
        projectName,
        origin: paired.origin,
        binding: boundAccount,
      };
    } else status.textContent = "Saved to " + projectName + ".";
    if (
      reused &&
      (draft.kind === "quote" || draft.kind === "page") &&
      !body.repairCaptureId
    )
      status.textContent =
        "Already in this project — existing source citation retained. " +
        status.textContent;
    wholePage?.attach({
      ...paired,
      projectId,
      captureId: receipt.captureId,
      parentIntent: receipt.parentIntent,
    });
    complete = true;
    if (!receipt.missingPictures?.length) draft = undefined;
    byId("cancel").textContent = "Close";
    byId("settings").hidden = true;
    byId("cancel").focus();
    if (!receipt.missingPictures?.length && body.kind !== "youtube") {
      // Closing now would lose the rest of the page.
      if (wholePage) wholePage.whenSaved(() => window.close());
      else setTimeout(() => window.close(), 900);
    }
  } catch (error) {
    status.textContent = error.message;
    if (error.status === 401) byId("settings").textContent = "Connect…";
    if (error.status === 403) {
      if (draft?.kind === "youtube")
        carried = {
          reason: reasonDirty.get(projectId) ? reason.value.trim() : "",
          note: note.value,
        };
      status.textContent =
        "This project is no longer open to you. Pick another project.";
      await load();
      status.textContent = "Pick another project for this capture.";
    }
    if (
      draft?.kind === "youtube" &&
      !time.checked &&
      (error.message.startsWith("Your Why changed;") ||
        error.message.startsWith("Why changed by ") ||
        error.message === "Reload the saved Why before editing it.")
    ) {
      reasonConflicts.add(projectId);
      reviewedWhy = undefined;
      byId("why-accept").hidden = true;
      byId("why-saved").textContent = "";
      syncYouTubeSubmit();
    } else byId("retry").hidden = false;
  } finally {
    busy = false;
    byId("cancel").disabled = false;
    byId("fields").disabled = complete || !readyToSave;
    projects.disabled = complete || !readyToSave;
    byId("submit").disabled = complete || !readyToSave || !projects.value;
    if (!complete && readyToSave) syncYouTubeSubmit();
  }
};

let repairTarget;
byId("repair-pictures").onclick = async () => {
  if (!repairTarget || busy) return;
  busy = true;
  byId("repair-pictures").disabled = true;
  try {
    const current = await verifiedConnection(await connection());
    if (
      !(await sameCaptureAccount(repairTarget.binding, current)) ||
      current.origin !== repairTarget.origin
    )
      throw new Error("Connect to the original account before retrying.");
    const result = await chrome.runtime.sendMessage({
      type: "vera.capture.repair-pictures",
      requestId,
    });
    if (!result?.ok)
      throw new Error(
        result?.error ||
          "Return to the original page and select the same passage.",
      );
    const receipt = await gateway(
      current.origin,
      "projects/" + encodeURIComponent(repairTarget.projectId) + "/captures",
      {
        ...result.payload,
        repairCaptureId: repairTarget.captureId,
      },
      current.key,
    );
    if (receipt.missingPictures?.length) {
      status.textContent =
        "Still missing: " +
        receipt.missingPictures.join(", ") +
        ". Try again from the same page.";
      return;
    }
    status.textContent =
      "Pictures added to your earlier save in " +
      repairTarget.projectName +
      ".";
    byId("repair-pictures").hidden = true;
    await releaseCapture();
    if (wholePage) wholePage.whenSaved(() => window.close());
    else setTimeout(() => window.close(), 900);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    byId("repair-pictures").disabled = false;
  }
};
function hasTypedText() {
  return (
    byId("topic-search").value.trim() ||
    formFields.some((id) => {
      const value = byId(id).value.trim();
      // A credit the page supplied is not something the person typed.
      return (
        value && !(id === "still-credit" && value === draft?.credit?.trim())
      );
    }) ||
    [...reasonDirty.values()].some(Boolean) ||
    [...noteDrafts.values()].some((value) => value.trim())
  );
}
document.onkeydown = (event) => {
  if (event.key === "Escape" && !busy) {
    event.preventDefault();
    if (
      !complete &&
      hasTypedText() &&
      !window.confirm("Discard what you typed?")
    )
      return;
    void byId("cancel").onclick();
  } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    if (!byId("submit").disabled) byId("save").requestSubmit();
  }
};

void load();

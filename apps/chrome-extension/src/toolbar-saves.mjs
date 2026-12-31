// Only extension-origin contexts can open this database. Do not persist a
// connection credential, an unsanitized URL, or arbitrary page HTML.
const DB = "vera.toolbar-saves";
const STORE = "saves";
const done = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export function toolbarSaveStore() {
  async function use(mode, action) {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore(STORE, { keyPath: "id" });
    const db = await done(request);
    try {
      const tx = db.transaction(STORE, mode);
      const committed = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
      const [value] = await Promise.all([
        done(action(tx.objectStore(STORE))),
        committed,
      ]);
      return value;
    } finally {
      db.close();
    }
  }
  return {
    put: (job) => use("readwrite", (store) => store.put(job)),
    get: (id) => use("readonly", (store) => store.get(id)),
    remove: (id) => use("readwrite", (store) => store.delete(id)),
    all: () => use("readonly", (store) => store.getAll()),
  };
}

export const isWebSave = (kind) => kind === "page" || kind === "quote";
const key = (topic) =>
  topic.trim().normalize("NFKC").toLocaleLowerCase("en-US");

export function saveFields(value = {}) {
  const notes = value.notes ?? "";
  const topics = value.topics ?? [];
  if (
    typeof notes !== "string" ||
    notes.length > 20_000 ||
    notes.includes("\0") ||
    !Array.isArray(topics) ||
    topics.length > 50 ||
    topics.some(
      (name) =>
        typeof name !== "string" ||
        !name.trim() ||
        name.trim().length > 80 ||
        /[\u0000-\u001f\u007f]/u.test(name),
    )
  )
    throw new Error("Check the note and topics.");
  return {
    notes,
    topics: [
      ...new Map(topics.map((name) => [key(name), name.trim()])).values(),
    ],
  };
}

export function captureBody(job) {
  const { longPage, ...payload } = job.payload;
  return {
    ...payload,
    requestId: job.id,
    topics: job.topics,
    ...(job.kind === "quote" || job.notes ? { notes: job.notes } : {}),
  };
}

function sameBinding(left, right) {
  return Boolean(
    left &&
    right &&
    left.origin === right.origin &&
    (left.accountId && right.accountId
      ? left.accountId === right.accountId
      : left.keyScope === right.keyScope),
  );
}

/** A durable job is accepted before the toolbar closes. The worker, not the
 * popup, owns its capture, upload, and retries. Inject adapters for focused
 * deterministic tests without Chrome, a database, or a real service. */
export class ToolbarSaves {
  constructor(tools) {
    this.tools = tools;
    this.store = tools.store;
    this.running = new Map();
    this.starting = new Set();
    this.retrying = new Set();
    this.edits = new Map();
    this.mutations = new Map();
    this.badgeOwners = new Map();
    this.runningTabs = new Map();
  }

  async badge(job) {
    try {
      // An older queued job may finish after a newer save on the same tab.
      if (job.tabId == null) {
        await this.tools.badge(job);
        return;
      }
      if (!this.badgeOwners.has(job.tabId)) {
        const latest = (await this.store.all())
          .filter((entry) => entry.tabId === job.tabId)
          .sort(
            (a, b) =>
              (b.activityAt ?? b.createdAt) - (a.activityAt ?? a.createdAt),
          )[0];
        if (latest) this.badgeOwners.set(job.tabId, latest.id);
      }
      if (this.badgeOwners.get(job.tabId) === job.id && !job.dismissed)
        await this.tools.badge(job);
    } catch {
      // Status is also available in the toolbar if the source tab is gone.
    }
  }

  async put(job, claimBadge = false) {
    await this.store.put(job);
    if (claimBadge && job.tabId != null)
      this.badgeOwners.set(job.tabId, job.id);
    await this.badge(job);
  }

  async nextActivity(tabId) {
    return (await this.store.all()).reduce(
      (latest, entry) =>
        entry.tabId === tabId
          ? Math.max(latest, (entry.activityAt ?? entry.createdAt) + 1)
          : latest,
      Date.now(),
    );
  }

  async status(tab, binding) {
    const jobs = (await this.store.all()).filter(
      (job) =>
        sameBinding(job.binding, binding) &&
        job.urlDigest === tab.urlDigest &&
        job.tabId === tab.id,
    );
    let job = jobs.sort(
      (a, b) => (b.activityAt ?? b.createdAt) - (a.activityAt ?? a.createdAt),
    )[0];
    if (!job) return null;
    this.badgeOwners.set(tab.id, job.id);
    if (job.dismissed) return null;
    if (job.quickQueued || job.longQueued) {
      await this.refreshJob(job.id);
      job = await this.store.get(job.id);
    }
    return this.describe(job);
  }

  describe(job) {
    const running =
      this.running.has(job.id) ||
      this.edits.has(job.id) ||
      this.retrying.has(job.id);
    // A suspended worker cannot claim that a previous operation is ongoing.
    const interrupted =
      (job.state === "saving" || job.annotationPending) && !running;
    return {
      id: job.id,
      kind: job.kind,
      state: interrupted ? "failed" : job.state,
      message: interrupted
        ? "The save was interrupted. Try again."
        : job.message,
      projectId: job.projectId,
      projectName: job.projectName,
      notes: job.notes,
      topics: job.topics,
      selection: job.selection,
      highlighted: job.highlighted,
      quickSaved: Boolean(job.receipt),
      canKeepPart: Boolean(
        (job.receipt || job.quickQueued) &&
        job.longResult &&
        !job.longReady &&
        !running &&
        !job.annotationPending,
      ),
      sourceId: job.receipt?.sourceId,
      annotate: job.annotate === true,
      annotationPending: Boolean(job.annotationPending),
      sourceUrl: job.payload?.url || job.sourceUrl,
      needsSource: this.needsSource(job),
      dismissed: job.dismissed === true,
      canRemove: this.canRemove(job, interrupted),
      createdAt: job.createdAt,
    };
  }

  needsSource(job) {
    return (
      !job.annotationPending &&
      ((!job.receipt && !job.quickQueued && !job.quickReady) ||
        Boolean(job.receipt?.missingPictures?.length) ||
        Boolean(
          job.longTarget && !job.longSaved && !job.longQueued && !job.longReady,
        ))
    );
  }

  // What still waits in the offline queue is delivered from there.
  canRemove(job, interrupted = false) {
    return (
      (interrupted || job.state === "failed") &&
      !job.quickQueued &&
      !job.longQueued &&
      !job.annotationPending
    );
  }

  async list(binding) {
    return (await this.store.all())
      .filter((job) => sameBinding(job.binding, binding))
      .map((job) => this.describe(job))
      .filter((job) => job.state !== "saved")
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async dismiss(id, tab, binding) {
    await this.mutate(id, async () => {
      const job = await this.owned(id, tab, binding);
      if (this.describe(job).state !== "failed")
        throw new Error("Only a failed save can be dismissed.");
      if (
        !job.payload &&
        !job.receipt &&
        !job.notes &&
        !job.topics.length &&
        !job.selection
      )
        // Nothing was captured or typed, so there is nothing to keep.
        await this.store.remove(id);
      else {
        // Keep the note, receipt and captured material in the recoverable list.
        job.dismissed = true;
        await this.store.put(job);
      }
      if (this.badgeOwners.get(tab.id) === id)
        await this.tools.clearBadge?.(tab).catch(() => {});
    });
  }

  /** Only after the person confirms it in Settings. */
  async remove(id, binding) {
    await this.mutate(id, async () => {
      const job = await this.owned(id, null, binding, true);
      if (this.retrying.has(id) || !this.describe(job).canRemove)
        throw new Error("This save changed. Look at it again.");
      await this.store.remove(id);
      if (job.tabId != null && this.badgeOwners.get(job.tabId) === id) {
        this.badgeOwners.delete(job.tabId);
        await this.tools.clearBadge?.({ id: job.tabId }).catch(() => {});
      }
    });
  }

  async start({
    tab,
    binding,
    kind,
    projectId,
    projectName,
    fields,
    annotate,
    selection,
    highlighted,
  }) {
    if (!isWebSave(kind) || !binding || !projectId)
      throw new Error("Choose a project.");
    if (this.starting.has(tab.id))
      throw new Error("A save is already starting.");
    this.starting.add(tab.id);
    try {
      const previous = await this.status(tab, binding);
      if (previous?.state === "saving" || this.runningTabs.has(tab.id))
        throw new Error("Finish or retry the previous save first.");
      const job = {
        id: this.tools.id(),
        tabId: tab.id,
        windowId: tab.windowId,
        urlDigest: tab.urlDigest,
        sourceUrl: tab.safeUrl,
        binding,
        kind,
        projectId,
        projectName,
        ...saveFields(fields),
        selection,
        highlighted,
        annotate,
        createdAt: await this.nextActivity(tab.id),
        state: "saving",
        message: "Saving…",
        progress: 0,
      };
      await this.put(job, true);
      this.launch(job, tab);
      return job.id;
    } finally {
      this.starting.delete(tab.id);
    }
  }

  async owned(id, tab, binding, recovery = false) {
    const job = await this.store.get(id);
    if (
      !job ||
      !sameBinding(job.binding, binding) ||
      (tab && job.urlDigest !== tab.urlDigest) ||
      (!recovery && (!tab || job.tabId !== tab.id))
    )
      throw new Error("Return to the original page and connection.");
    return job;
  }

  async retry(id, tab, binding, keepPart = false) {
    // Claim synchronously before any durable read/write. Two toolbar messages
    // must not start competing captures for the same retained pixels.
    if (this.retrying.has(id) || this.running.has(id) || this.edits.has(id))
      throw new Error("This save is still running.");
    if (tab && this.starting.has(tab.id))
      throw new Error("A save is already starting.");
    if (tab) this.starting.add(tab.id);
    this.retrying.add(id);
    try {
      await this.mutations.get(id)?.catch(() => {});
      const job = await this.owned(id, tab, binding, true);
      if (
        !tab &&
        this.needsSource(job) &&
        (!keepPart ||
          job.receipt?.missingPictures?.length ||
          (!job.receipt && !job.quickQueued && !job.quickReady))
      )
        throw new Error(
          "Return to the original page and reopen the VERA menu to try again.",
        );
      if (tab && this.runningTabs.has(tab.id))
        throw new Error("Finish or retry the previous save first.");
      if (
        keepPart &&
        ((!job.receipt && !job.quickQueued) ||
          !job.longResult ||
          job.longReady ||
          job.annotationPending ||
          job.state === "saved")
      )
        throw new Error("There is no checked part to keep.");
      if (job.state === "queued")
        throw new Error("This save is already waiting to be sent.");
      if (tab) job.activityAt = await this.nextActivity(tab.id);
      if (job.annotationPending) {
        if (tab) {
          job.tabId = tab.id;
          job.windowId = tab.windowId;
        } else {
          delete job.tabId;
          delete job.windowId;
        }
        delete job.dismissed;
        await this.put(job, true);
        this.edit(job);
      } else {
        if (job.state === "saved") throw new Error("Already saved.");
        if (keepPart) job.longReady = true;
        job.state = "saving";
        job.progress = 0;
        job.message = "Trying again…";
        // A new explicit retry may rebind to the same exact source in a
        // different document. Do not weaken within-attempt navigation checks.
        if (tab) {
          job.tabId = tab.id;
          job.windowId = tab.windowId;
          job.allowReload = true;
        } else {
          delete job.tabId;
          delete job.windowId;
        }
        delete job.dismissed;
        await this.put(job, true);
        this.launch(job, tab);
      }
      return id;
    } finally {
      this.retrying.delete(id);
      if (tab) this.starting.delete(tab.id);
    }
  }

  launch(job, tab) {
    if (tab) this.runningTabs.set(tab.id, job.id);
    const operation = this.run(job, tab);
    this.running.set(job.id, operation);
    void operation
      .finally(() => {
        this.running.delete(job.id);
        if (tab && this.runningTabs.get(tab.id) === job.id)
          this.runningTabs.delete(tab.id);
      })
      .catch(() => {});
  }

  async run(job, tab) {
    const awake = this.tools.keepAwake?.();
    const sink = this.tools.captureTimingSink;
    const timing = typeof sink === "function" ? { milestones: {} } : undefined;
    const started = timing ? performance.now() : 0;
    const mark = (stage) => {
      if (timing)
        timing.milestones[stage] = Math.round(performance.now() - started);
    };
    try {
      const paired = await this.tools.connection(job.binding);
      if (!job.receipt && !job.quickQueued) {
        if (!job.quickReady) {
          const result = await this.tools.capture(job, tab, async (draft) => {
            job.payload = draft.payload;
            job.navigationKey = draft.navigationKey;
            await this.store.put(job);
          });
          job.payload = result.payload;
          if (job.kind === "quote")
            job.selection = result.payload.quote.text.trim().slice(0, 500);
          job.navigationKey = result.navigationKey;
          delete job.allowReload;
          job.longTarget = result.longTarget;
          job.quickReady = true;
          await this.store.put(job);
          mark("quickReady");
        }
        mark("quickSend");
        const receipt = await this.tools.upload(
          paired,
          job.projectId,
          captureBody(job),
          job,
        );
        if (receipt?.projectId) {
          job.projectId = receipt.projectId;
          job.projectName = receipt.projectName;
        }
        job.parentIntent = receipt?.parentIntent;
        if (receipt?.queued) {
          job.quickQueued = true;
          job.queueProblem = receipt.problem;
        } else {
          if (receipt?.captureId !== job.id || !receipt.sourceId)
            throw new Error("VERA did not confirm this save. Try again.");
          const { parentIntent, projectId, projectName, ...confirmed } =
            receipt;
          job.receipt = confirmed;
        }
        await this.store.put(job);
        mark(receipt?.queued ? "quickQueued" : "quickReceipt");
      } else if (job.receipt?.missingPictures?.length) {
        const result = await this.tools.capture(job, tab, async () => {});
        mark("quickReady");
        mark("quickSend");
        const receipt = await this.tools.upload(
          paired,
          job.projectId,
          {
            ...result.payload,
            repairCaptureId: job.receipt.captureId,
          },
          job,
        );
        if (
          receipt?.captureId !== job.receipt.captureId ||
          receipt.sourceId !== job.receipt.sourceId
        )
          throw new Error(
            "VERA did not confirm the picture repair. Try again.",
          );
        job.receipt = receipt;
        job.navigationKey = result.navigationKey;
        delete job.allowReload;
        await this.store.put(job);
        mark("quickReceipt");
      }
      if (job.longTarget && !job.longSaved && !job.longQueued) {
        if (!job.longReady) {
          if (timing) timing.wholePage = {};
          const captureTiming = timing && {
            timings: timing.wholePage,
            onRestored: () => mark("tabRestored"),
          };
          mark("longStart");
          const result = await this.tools.longPage(
            job,
            tab,
            (progress) => {
              job.progress = Math.round(progress * 100);
              void this.badge(job);
            },
            captureTiming,
          );
          mark("longReady");
          job.longResult = result.page;
          job.longReady = result.complete;
          job.longMessage = result.message;
          if (!job.receipt && job.quickQueued)
            job.longMessage = job.longMessage?.replace(
              /Your quick picture is saved\./gu,
              "Your quick picture is waiting to be sent.",
            );
          await this.store.put(job);
          if (!result.complete) throw new Error(result.message);
        }
        mark("longSend");
        const result = await this.tools.uploadLong(paired, job, job.longResult);
        if (result?.queued) {
          job.longQueued = true;
          job.queueProblem = result.problem || job.queueProblem;
        } else {
          job.longSaved = true;
          delete job.longResult;
        }
        await this.store.put(job);
        mark(result?.queued ? "longQueued" : "longReceipt");
      }
      if (job.quickQueued || job.longQueued) {
        this.waiting(job);
        await this.put(job);
      } else {
        if (job.receipt?.missingPictures?.length)
          throw new Error("Saved. Some pictures are missing; try again.");
        await this.complete(job);
      }
    } catch (error) {
      job.state = "failed";
      job.message = this.tools.error(error, job);
      if (!job.receipt && job.quickQueued)
        job.message = job.message.replace(
          /Your quick picture is saved\./gu,
          "Your quick picture is waiting to be sent.",
        );
      await this.put(job);
    } finally {
      awake?.();
      if (timing) {
        mark("finished");
        try {
          void Promise.resolve(sink(timing)).catch(() => {});
        } catch {
          // A test listener cannot affect a saved or queued capture.
        }
      }
    }
  }

  waiting(job) {
    job.state = "queued";
    job.message = !job.queueProblem
      ? "Waiting for VERA to confirm your save."
      : job.queueProblem === "connection"
        ? "Your save is kept. Open Settings to connect again."
        : job.queueProblem === "project"
          ? "Your save is kept. Open Settings to choose another project."
          : "Your save is kept. Open Settings to review it.";
  }

  async complete(job) {
    job.state = "saved";
    job.message =
      "Saved to " +
      job.projectName +
      "." +
      (job.longMessage
        ? " " +
          job.longMessage.replace(
            /Your quick picture is waiting to be sent\./gu,
            "Your quick picture is saved.",
          )
        : "");
    delete job.longMessage;
    delete job.payload;
    delete job.longTarget;
    delete job.longResult;
    delete job.navigationKey;
    delete job.parentIntent;
    delete job.queueProblem;
    delete job.allowReload;
    await this.put(job);
    await this.tools.forgetQueue?.(job).catch(() => {});
  }

  async refreshJob(id) {
    return this.mutate(id, async () => {
      if (this.running.has(id) || this.retrying.has(id) || this.edits.has(id))
        return;
      const job = await this.store.get(id);
      if (!job || (!job.quickQueued && !job.longQueued)) return;
      const status = await this.tools.queueStatus?.(job);
      if (!status) return;
      const before = JSON.stringify(job);
      if (status.projectId !== job.projectId) {
        // Settings is the only authority to change the destination.
        job.projectId = status.projectId;
        job.projectName = status.projectName;
        delete job.receipt;
        job.quickQueued = true;
      }
      if (
        status.quick?.receipt?.captureId === job.id &&
        status.quick.receipt.sourceId
      ) {
        job.receipt = status.quick.receipt;
        job.parentIntent = status.quick.parentIntent;
        delete job.quickQueued;
      }
      if (
        job.longQueued &&
        status.whole &&
        !status.whole.queued &&
        status.whole.receipt
      ) {
        job.longSaved = true;
        delete job.longQueued;
        delete job.longResult;
      }
      job.queueProblem = status.quick?.problem || status.whole?.problem;
      if (job.state === "queued") {
        if (job.quickQueued || job.longQueued) this.waiting(job);
        else if (job.receipt?.missingPictures?.length) {
          job.state = "failed";
          job.message = "Saved. Some pictures are missing; try again.";
        } else if (job.receipt && (!job.longTarget || job.longSaved)) {
          await this.complete(job);
          return;
        }
      }
      // An unchanged save must not raise a warning that was already seen.
      if (JSON.stringify(job) !== before) await this.put(job);
    });
  }

  async refreshQueued() {
    for (const job of await this.store.all())
      if (job.quickQueued || job.longQueued) await this.refreshJob(job.id);
  }

  mutate(id, callback) {
    const previous = this.mutations.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(callback);
    this.mutations.set(id, next);
    void next
      .finally(() => {
        if (this.mutations.get(id) === next) this.mutations.delete(id);
      })
      .catch(() => {});
    return next;
  }

  async annotate(id, tab, binding, fields) {
    await this.mutate(id, async () => {
      const job = await this.owned(id, tab, binding);
      if (!job.annotate || !job.receipt || this.running.has(id))
        throw new Error("Wait for the save to finish.");
      const values = saveFields(fields);
      job.topics = saveFields({
        topics: [
          ...new Map(
            [...job.topics, ...values.topics].map((name) => [key(name), name]),
          ).values(),
        ],
      }).topics;
      job.confirmedNote ??= job.notes;
      job.notes = values.notes;
      job.annotationDesired = { topics: job.topics, notes: job.notes };
      job.annotationPending ??= {
        topics: job.topics,
        note: { expected: job.confirmedNote, value: job.notes },
      };
      await this.store.put(job);
      this.edit(job);
    });
  }

  edit(job) {
    if (this.edits.has(job.id)) return;
    const operation = this.sendAnnotation(job.id);
    this.edits.set(job.id, operation);
    void operation
      .finally(() => {
        if (this.edits.get(job.id) === operation) this.edits.delete(job.id);
      })
      .catch(() => {});
  }

  async sendAnnotation(id) {
    const awake = this.tools.keepAwake?.();
    try {
      while (true) {
        const job = await this.store.get(id);
        if (!job.annotationPending) return;
        try {
          const paired = await this.tools.connection(job.binding);
          const response = await this.tools.annotate(
            paired,
            job,
            job.annotationPending,
          );
          if (response?.notes !== job.annotationPending.note.value)
            throw new Error("VERA did not confirm the note. Try again.");
          const more = await this.mutate(id, async () => {
            const latest = await this.store.get(id);
            latest.confirmedNote = response.notes;
            const desired = latest.annotationDesired;
            const pending = latest.annotationPending;
            if (
              desired &&
              (desired.notes !== response.notes ||
                JSON.stringify(desired.topics) !==
                  JSON.stringify(pending.topics))
            ) {
              latest.annotationPending = {
                topics: desired.topics,
                note: { expected: response.notes, value: desired.notes },
              };
              await this.store.put(latest);
              return true;
            }
            delete latest.annotationPending;
            delete latest.annotationDesired;
            latest.state = "saved";
            latest.message = "Saved to " + latest.projectName + ".";
            await this.put(latest);
            return false;
          });
          if (!more) return;
        } catch (error) {
          await this.mutate(id, async () => {
            const latest = await this.store.get(id);
            latest.state = "failed";
            latest.message = this.tools.error(error, latest);
            await this.put(latest);
          });
          return;
        }
      }
    } finally {
      awake?.();
    }
  }
}

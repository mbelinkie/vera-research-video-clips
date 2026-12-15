/** Test-only reconciliation. Acknowledgements are ordered by version, not response time. */
export type LedgerRecord = {
  kind: "source" | "item" | "comment";
  id: string;
  version: number;
  value: string;
  topics?: string[];
};
export type LedgerEvent = {
  actor: string;
  intent: string;
  at: number;
  outcome: "created" | "updated" | "replayed" | "reused" | "refused";
  status: number;
  expectedVersion?: number;
  record?: LedgerRecord;
  reason?: string;
  request?: unknown;
};

const identity = (r: LedgerRecord) => r.kind + ":" + r.id;
const signature = (r: LedgerRecord) =>
  JSON.stringify([
    r.kind,
    r.id,
    r.version,
    r.value,
    [...(r.topics ?? [])].sort(),
  ]);

export function reconcileLedger(
  baseline: LedgerRecord[],
  events: LedgerEvent[],
  actual: LedgerRecord[],
) {
  const expected = new Map<string, LedgerRecord>();
  const history = new Map<string, Set<string>>();
  const intents = new Map<string, LedgerRecord>();
  const put = (r: LedgerRecord) => {
    const key = identity(r);
    if (expected.has(key)) throw Error("duplicate creation: " + key);
    expected.set(key, r);
    history.set(key, new Set([signature(r)]));
  };
  baseline.forEach(put);
  for (const event of events.filter((e) => e.outcome === "created")) {
    if (event.status !== 201 || !event.record)
      throw Error("invalid create acknowledgement");
    const key = event.actor + ":" + event.intent;
    if (intents.has(key)) throw Error("duplicate intent: " + key);
    intents.set(key, event.record);
    put(event.record);
  }
  const updates = events
    .filter((e) => e.outcome === "updated")
    .sort((a, b) => (a.record?.version ?? 0) - (b.record?.version ?? 0));
  for (const event of updates) {
    const r = event.record;
    if (!r || event.status !== 200)
      throw Error("invalid update acknowledgement");
    const key = identity(r);
    const prior = expected.get(key);
    if (
      !prior ||
      event.expectedVersion !== prior.version ||
      r.version !== prior.version + 1
    )
      throw Error("missing or duplicate version transition: " + key);
    expected.set(key, r);
    history.get(key)!.add(signature(r));
  }
  for (const event of events) {
    if (event.outcome === "refused") {
      if (event.status !== 409 || !event.reason?.trim() || event.record)
        throw Error("unresolved refusal: " + event.intent);
    } else if (event.outcome === "replayed" || event.outcome === "reused") {
      if (
        event.outcome === "reused" &&
        (event.status !== 200 || event.record?.kind !== "source")
      )
        throw Error("invalid source reuse: " + event.intent);
      const r = event.record;
      if (
        !r ||
        ![200, 201].includes(event.status) ||
        !history.get(identity(r))?.has(signature(r))
      )
        throw Error("unknown replay or reuse: " + event.intent);
      if (
        event.outcome === "replayed" &&
        identity(intents.get(event.actor + ":" + event.intent) ?? r) !==
          identity(r)
      )
        throw Error("replay changed identity: " + event.intent);
      if (
        event.outcome === "replayed" &&
        !intents.has(event.actor + ":" + event.intent)
      )
        throw Error("replay without acknowledgement: " + event.intent);
    }
  }
  const seen = new Set<string>();
  for (const record of actual) {
    const key = identity(record);
    const wanted = expected.get(key);
    if (seen.has(key) || !wanted || signature(wanted) !== signature(record))
      throw Error("duplicate, unexplained or changed persisted record: " + key);
    seen.add(key);
  }
  if (seen.size !== expected.size) throw Error("missing persisted records");
  return { records: seen.size, acknowledgements: events.length };
}

export function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

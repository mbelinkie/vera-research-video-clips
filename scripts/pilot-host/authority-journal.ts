// TL#1256: independently anchored recovery authority. Neither copy belongs
// in an application backup. A torn write is a refusal, not a repair signal.
import {
  createHmac,
  createHash,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, mkdir, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { writeState, syncDirectory } from "./files.ts";
import {
  captureJournal,
  publishElsewhere,
  queueSnapshot,
  snapshotFailed,
  startPublisher,
  type JournalCapture,
  type SnapshotTarget,
} from "./journal-snapshot.ts";
import type { CanonicalAuthority } from "./shared-canonical-baseline.ts";
import type { AdmissionFence } from "./shared-admission-fence.ts";

export type CanonicalBaseline = {
  format: 1;
  fence: AdmissionFence;
  checkpoint: JournalCheckpoint;
  manifestDigest: string;
  authority: CanonicalAuthority;
};
export type AuthenticatedBaseline = CanonicalBaseline & { mac: string };

export type MaintenanceStage = {
  format: 1;
  fence: AdmissionFence;
  checkpoint: JournalCheckpoint;
  manifestDigest: string;
  kind: "backup" | "restore" | "update" | "rollback";
  stage: "prepared" | "started" | "verified";
  evidenceDigest: string;
  /** #1239: only a backup taken while both services ran. Such backups do not
   * close anything, so several share an epoch and only this orders them. */
  takenAt?: string;
};
type SignedStage = MaintenanceStage & { mac: string };

/** What was proved immediately before a closed fence is reopened. Written to
 * both devices before any login is enabled, so an interrupted opening is
 * recognised and closed again instead of guessed at. */
export type PromotionRecord = {
  format: 1;
  fence: AdmissionFence;
  database: AdmissionFence["database"];
  checkpoint: JournalCheckpoint;
  kind: "reopen" | "restore" | "update" | "rollback";
  evidenceDigest: string;
};

import {
  assertExactReceipt,
  assertExactAbortProof,
  type AuthorityAbortProof,
  validExactIntent,
  type AuthorityReceiptProof,
  type ExactAuthorityAction,
  type ExactAuthorityIntent,
  type ReceiptKey,
} from "./authority-receipts.ts";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const hash = /^[0-9a-f]{64}$/u;
const maxGeneration = 2147483647;
const zero = "0".repeat(64);
const refuse = () =>
  new Error("Shared authority journal incomplete or invalid");
const stamp = (n: unknown): n is number =>
  typeof n === "number" &&
  Number.isSafeInteger(n) &&
  n > 0 &&
  n <= maxGeneration;

type Role = "owner" | "administrator" | "editor" | "researcher" | "viewer";
const role = (value: unknown): value is Role =>
  typeof value === "string" &&
  ["owner", "administrator", "editor", "researcher", "viewer"].includes(value);
const admissionStamp = (n: unknown) =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const keys = (value: object, expected: string[]) =>
  Object.keys(value).sort().join(",") === expected.sort().join(",");

export type Denial =
  | ExactAuthorityIntent
  | {
      kind: "remove";
      project: string;
      user: string;
      generation: number;
      priorRole: Role;
    }
  | {
      kind: "role-change";
      project: string;
      user: string;
      generation: number;
      priorRole: Role;
      nextRole: Role;
    }
  | { kind: "disable"; user: string; generation: number }
  | { kind: "closure"; project: string }
  | {
      kind: "transfer";
      project: string;
      user: string;
      replacement: string;
      generation: number;
      replacementGeneration: number;
    };

export type JournalAction =
  | { kind: "reserve"; ceiling: number }
  | { kind: "intent"; op: string; denial: Denial }
  | { kind: "committed"; op: string; resultingGenerations: number[] }
  | { kind: "receipt-committed"; op: string; proof: AuthorityReceiptProof }
  | { kind: "receipt-aborted"; op: string; proof: AuthorityAbortProof }
  | { kind: "aborted"; op: string };

type RecordBody = {
  format: 1;
  deployment: string;
  sequence: number;
  previous: string;
  action: JournalAction;
};
type JournalRecord = RecordBody & { mac: string };
export type JournalCheckpoint = {
  deployment: string;
  sequence: number;
  head: string;
  ceiling: number;
};
type Anchor = JournalCheckpoint & { mac: string };
export type VerifiedJournal = JournalCheckpoint & {
  records: readonly JournalRecord[];
  pending: ReadonlyMap<string, Denial>;
  committed: readonly { sequence: number; op: string; denial: Denial }[];
};

function validDenial(d: Denial): boolean {
  if (!d || typeof d !== "object") return false;
  switch (d.kind) {
    case "exact-actions":
      return validExactIntent(d);
    case "remove":
      return (
        keys(d, ["kind", "project", "user", "generation", "priorRole"]) &&
        uuid.test(d.project) &&
        uuid.test(d.user) &&
        stamp(d.generation) &&
        role(d.priorRole)
      );
    case "role-change":
      return (
        keys(d, [
          "kind",
          "project",
          "user",
          "generation",
          "priorRole",
          "nextRole",
        ]) &&
        uuid.test(d.project) &&
        uuid.test(d.user) &&
        stamp(d.generation) &&
        role(d.priorRole) &&
        role(d.nextRole) &&
        d.priorRole !== d.nextRole
      );
    case "disable":
      return (
        keys(d, ["kind", "user", "generation"]) &&
        uuid.test(d.user) &&
        admissionStamp(d.generation)
      );
    case "closure":
      return keys(d, ["kind", "project"]) && uuid.test(d.project);
    case "transfer":
      return (
        keys(d, [
          "kind",
          "project",
          "user",
          "replacement",
          "generation",
          "replacementGeneration",
        ]) &&
        uuid.test(d.project) &&
        uuid.test(d.user) &&
        uuid.test(d.replacement) &&
        d.user !== d.replacement &&
        stamp(d.generation) &&
        stamp(d.replacementGeneration)
      );
    default:
      return false;
  }
}

const bytes = (value: unknown) => JSON.stringify(value);
const digest = (value: unknown) =>
  createHash("sha256").update(bytes(value)).digest("hex");
const authenticate = (key: Uint8Array, domain: string, value: unknown) =>
  createHmac("sha256", key)
    .update(domain + "\0" + bytes(value))
    .digest("hex");
const equal = (a: string, b: string) =>
  hash.test(a) &&
  hash.test(b) &&
  timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

function verifyRecords(
  records: JournalRecord[],
  deployment: string,
  key: Uint8Array,
): VerifiedJournal {
  if (!uuid.test(deployment) || key.length !== 32 || !records.length)
    throw refuse();
  let head = zero;
  let ceiling = 0;
  const pending = new Map<string, Denial>();
  const receiptKeys = new Map<string, ReceiptKey>();
  const seen = new Set<string>();
  const committed: { sequence: number; op: string; denial: Denial }[] = [];
  for (const [index, row] of records.entries()) {
    const { mac, ...body } = row;
    if (
      !keys(row, [
        "format",
        "deployment",
        "sequence",
        "previous",
        "action",
        "mac",
      ]) ||
      body.format !== 1 ||
      body.deployment !== deployment ||
      body.sequence !== index + 1 ||
      body.previous !== head ||
      !equal(mac, authenticate(key, "record", body))
    )
      throw refuse();
    const action = body.action;
    switch (action.kind) {
      case "reserve":
        if (
          !keys(action, ["kind", "ceiling"]) ||
          pending.size !== 0 ||
          !stamp(action.ceiling) ||
          action.ceiling <= ceiling
        )
          throw refuse();
        ceiling = action.ceiling;
        break;
      case "intent":
        if (
          !keys(action, ["kind", "op", "denial"]) ||
          !ceiling ||
          !uuid.test(action.op) ||
          seen.has(action.op) ||
          !validDenial(action.denial) ||
          (action.denial.kind === "exact-actions" && pending.size !== 0)
        )
          throw refuse();
        seen.add(action.op);
        pending.set(action.op, action.denial);
        if (action.denial.kind === "exact-actions") {
          receiptKeys.set(action.op, {
            op: action.op,
            deployment,
            sequence: body.sequence,
            hash: digest(row),
            epoch: action.denial.epoch,
            actions: action.denial.actions,
          });
        }
        break;
      case "aborted":
        // A bare assertion can never establish that a writer aborted.
        throw refuse();
      case "receipt-aborted": {
        const denial = pending.get(action.op);
        const expected = receiptKeys.get(action.op);
        if (
          !keys(action, ["kind", "op", "proof"]) ||
          denial?.kind !== "exact-actions" ||
          !expected
        )
          throw refuse();
        assertExactAbortProof(action.proof, expected);
        pending.delete(action.op);
        receiptKeys.delete(action.op);
        break;
      }
      case "receipt-committed": {
        const denial = pending.get(action.op);
        const expected = receiptKeys.get(action.op);
        if (
          !keys(action, ["kind", "op", "proof"]) ||
          denial?.kind !== "exact-actions" ||
          !expected
        )
          throw refuse();
        assertExactReceipt(action.proof, expected, ceiling);
        committed.push({ sequence: body.sequence, op: action.op, denial });
        pending.delete(action.op);
        receiptKeys.delete(action.op);
        break;
      }
      case "committed": {
        const denial = pending.get(action.op);
        if (!denial || denial.kind === "exact-actions") throw refuse();
        if (
          !keys(action, ["kind", "op", "resultingGenerations"]) ||
          !Array.isArray(action.resultingGenerations) ||
          !action.resultingGenerations.every(
            (n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0,
          ) ||
          (denial.kind === "transfer" &&
            action.resultingGenerations.length !== 2) ||
          ((denial.kind === "remove" ||
            denial.kind === "role-change" ||
            denial.kind === "disable") &&
            (action.resultingGenerations.length !== 1 ||
              action.resultingGenerations[0]! <= denial.generation)) ||
          (denial.kind === "transfer" &&
            (action.resultingGenerations[0]! <= denial.generation ||
              action.resultingGenerations[1]! <=
                denial.replacementGeneration)) ||
          (denial.kind !== "disable" &&
            action.resultingGenerations.some((n) => n > ceiling))
        )
          throw refuse();
        committed.push({ sequence: body.sequence, op: action.op, denial });
        pending.delete(action.op);
        break;
      }
      default:
        throw refuse();
    }
    head = digest(row);
  }
  if (!ceiling) throw refuse();
  return {
    deployment,
    sequence: records.length,
    head,
    ceiling,
    records,
    pending,
    committed,
  };
}

async function privateFile(path: string): Promise<Buffer> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      stat.size > 64 * 1024 * 1024
    )
      throw refuse();
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function privateRoot(path: string) {
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    (await realpath(path)) !== path
  )
    throw refuse();
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    (info.mode & 0o777) !== 0o700 ||
    info.uid !== process.getuid?.()
  )
    throw refuse();
  return info;
}

export type JournalPaths = {
  primary: string;
  independent: string;
  deployment: string;
  /** #1238: keep an encrypted copy in iCloud Drive. Only with it may both
   * folders be on one disk: a dead disk then takes both. */
  snapshot?: SnapshotTarget;
};

async function validatePaths(p: JournalPaths) {
  const [a, b] = await Promise.all([
    privateRoot(p.primary),
    privateRoot(p.independent),
  ]);
  // Separate directories are not independent durability. Require different
  // mounted devices; provisioning and backup-root exclusion remain operator duties.
  // One device needs the explicit setting, and folders that do not overlap.
  const holds = (x: string, y: string) => (y + "/").startsWith(x + "/");
  if (
    p.primary === p.independent ||
    (a.dev === b.dev &&
      (!p.snapshot ||
        a.ino === b.ino ||
        holds(p.primary, p.independent) ||
        holds(p.independent, p.primary)))
  )
    throw refuse();
}

export class AuthorityJournal {
  private turn: Promise<void> = Promise.resolve();
  private uncaptured = false;
  /** The folder's own time when it was last captured without a lock. */
  private capturedAt = 0;
  private publisher: ReturnType<typeof startPublisher> | undefined;
  constructor(private readonly paths: JournalPaths) {}

  // The local journal is the authority. A copy that fails never fails the
  // change it follows: it is reported, tried again, and `status` shows its age.
  // A capture that failed is not made again once a later one succeeds: every
  // copy holds the whole history, so only its own number is skipped.
  // Everything here is on the local disk; only the publisher touches iCloud.
  private queue(capture: () => Promise<JournalCapture>): Promise<void> {
    const { snapshot, independent, deployment } = this.paths;
    if (!snapshot) return Promise.resolve();
    this.turn = this.turn.then(async () => {
      try {
        await queueSnapshot(
          snapshot.keyFile,
          independent,
          deployment,
          await capture(),
        );
        this.uncaptured = false;
        this.publisher?.wake();
      } catch (error) {
        this.uncaptured = true;
        snapshotFailed(error);
      }
    });
    return this.turn;
  }
  /** Only under the writer or maintenance lock. */
  private captureLocked() {
    return this.queue(() => captureJournal(this.paths.independent));
  }
  /** Without a lock, for the broker: whatever a crash or a full disk left
   * uncaptured. Refused if anything was written meanwhile. */
  private captureIdle() {
    return this.queue(async () => {
      this.capturedAt = await this.changedAt();
      const before = await this.verify();
      const capture = await captureJournal(this.paths.independent);
      if ((await this.verify()).head !== before.head) throw refuse();
      return capture;
    });
  }
  /** Every file here is replaced by a rename, which this folder's time shows. */
  private async changedAt() {
    return (await lstat(this.paths.independent)).mtimeMs;
  }
  /** What another process wrote: a backup taken while this broker runs records
   * its stages here but never writes to the queue (#1239). Once nothing changed
   * between two looks, so that its three records usually make one copy. */
  private watchChanges(everyMs: number) {
    let seen = this.capturedAt;
    return setInterval(() => {
      void this.changedAt().then(async (now) => {
        const settled = now === seen;
        seen = now;
        if (settled && now !== this.capturedAt) await this.captureIdle();
      }, snapshotFailed);
    }, everyMs);
  }
  /** The running broker only, before it accepts a change: the one process that
   * sends the queue to iCloud Drive. Returns how to stop, which never waits. */
  async startSnapshots(
    start: typeof startPublisher = startPublisher,
    everyMs = 60_000,
  ): Promise<() => void> {
    const { snapshot, independent, deployment } = this.paths;
    if (!snapshot) return () => undefined;
    await this.captureIdle();
    const publisher = start(
      independent,
      snapshot.folder,
      deployment,
      snapshot.rehearsal &&
        publishElsewhere(
          independent,
          snapshot.folder,
          deployment,
          snapshot.rehearsal,
        ),
    );
    this.publisher = publisher;
    const timer = setInterval(() => {
      if (this.uncaptured) void this.captureIdle();
      publisher.retry();
    }, everyMs);
    const watch = this.watchChanges(Math.min(everyMs, 5_000));
    return () => {
      clearInterval(watch);
      clearInterval(timer);
      publisher.stop();
    };
  }

  /** One try, for a restore that may end with no broker running. False if the
   * copy did not get into the folder in time. Never while a broker runs. */
  async publishOnce(
    run?: ReturnType<typeof publishElsewhere>,
    limitMs = 30_000,
  ): Promise<boolean> {
    const { snapshot, independent, deployment } = this.paths;
    if (!snapshot) return true;
    await this.captureIdle();
    if (this.uncaptured) return false;
    try {
      await (
        run ??
        publishElsewhere(
          independent,
          snapshot.folder,
          deployment,
          snapshot.rehearsal,
        )
      )(AbortSignal.timeout(limitMs));
      return true;
    } catch (error) {
      snapshotFailed(error);
      return false;
    }
  }

  private async key() {
    await validatePaths(this.paths);
    const key = await privateFile(join(this.paths.independent, "key"));
    if (key.length !== 32) throw refuse();
    return key;
  }

  private async read(key: Uint8Array): Promise<VerifiedJournal> {
    const primary = await privateFile(
      join(this.paths.primary, "journal.ndjson"),
    );
    if (!primary.length || primary[primary.length - 1] !== 10) throw refuse();
    const records = primary
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as JournalRecord);
    const state = verifyRecords(records, this.paths.deployment, key);
    const mirror = await privateFile(
      join(this.paths.independent, "journal.ndjson"),
    );
    if (!primary.equals(mirror)) throw refuse();
    const { mac, ...anchor } = JSON.parse(
      (await privateFile(join(this.paths.independent, "anchor.json"))).toString(
        "utf8",
      ),
    ) as Anchor;
    if (
      !keys(anchor, ["deployment", "sequence", "head", "ceiling"]) ||
      !equal(mac, authenticate(key, "anchor", anchor)) ||
      anchor.deployment !== state.deployment ||
      anchor.sequence !== state.sequence ||
      anchor.head !== state.head ||
      anchor.ceiling !== state.ceiling
    )
      throw refuse();
    return state;
  }

  async verify(): Promise<VerifiedJournal> {
    const absent = async () => {
      try {
        await lstat(join(this.paths.primary, "writer.lock"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      throw refuse();
    };
    await absent();
    const state = await this.read(await this.key());
    await absent();
    return state;
  }

  /** Trusted maintenance only. The caller must capture the authority and
   * manifest under the same held terminal drain, not from a runtime request. */
  async sealBaseline(
    baseline: CanonicalBaseline,
  ): Promise<AuthenticatedBaseline> {
    const latest = await this.verify();
    planDenialReplay(baseline.checkpoint, latest);
    if (
      baseline.format !== 1 ||
      baseline.fence.mode !== "closed" ||
      baseline.fence.deployment !== latest.deployment ||
      baseline.checkpoint.head !== latest.head ||
      !hash.test(baseline.manifestDigest)
    )
      throw refuse();
    return {
      ...baseline,
      mac: authenticate(await this.key(), "canonical-baseline-v1", baseline),
    };
  }

  async verifyBaseline(
    signed: AuthenticatedBaseline,
    manifestDigest: string,
    latest: VerifiedJournal,
  ): Promise<CanonicalBaseline> {
    const { mac, ...baseline } = signed;
    if (
      baseline.format !== 1 ||
      baseline.fence.mode !== "closed" ||
      baseline.fence.deployment !== latest.deployment ||
      baseline.manifestDigest !== manifestDigest ||
      !hash.test(manifestDigest) ||
      !equal(
        mac,
        authenticate(await this.key(), "canonical-baseline-v1", baseline),
      )
    )
      throw refuse();
    planDenialReplay(baseline.checkpoint, latest);
    const current = await this.verify();
    if (current.head !== latest.head || current.sequence !== latest.sequence)
      throw refuse();
    return baseline;
  }

  /** Record on both independent devices BEFORE starting the next side effect.
   * Torn, missing or divergent copies refuse. A started stage is uncertainty,
   * never permission to rerun the destructive operation. No promotion here.
   * Only the coordinator's held maintenance lock may call this method. */
  private async readCopies(name: string) {
    const paths = [this.paths.primary, this.paths.independent].map((p) =>
      join(p, name),
    );
    const read = async (path: string) => {
      try {
        return await privateFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
    };
    const [a, b] = await Promise.all(paths.map(read));
    if (!a && !b) return { paths, text: undefined };
    if (!a || !b || !a.equals(b)) throw refuse();
    return { paths, text: a.toString("utf8") };
  }

  private async writeCopies(paths: string[], signed: unknown) {
    await writeState(paths[0]!, signed);
    await writeState(paths[1]!, signed);
    const [left, right] = await Promise.all(paths.map(privateFile));
    if (!left || !right || !left.equals(right)) throw refuse();
  }

  // An update keeps its own backup under the same held fence, so the two
  // stages of one operation are separate records.
  private async readStageCopies(
    operation: string,
    kind: MaintenanceStage["kind"],
    key: Uint8Array,
  ) {
    if (!uuid.test(operation)) throw refuse();
    const { paths, text } = await this.readCopies(
      "maintenance-" +
        operation +
        (kind === "backup" ? "" : "-" + kind) +
        ".json",
    );
    if (text === undefined) return { paths, prior: undefined };
    const { mac, ...prior } = JSON.parse(text) as SignedStage;
    if (
      !equal(mac, authenticate(key, "maintenance-stage-v1", prior)) ||
      prior.format !== 1 ||
      prior.fence.mode !== "closed" ||
      prior.fence.operation !== operation ||
      prior.fence.deployment !== this.paths.deployment ||
      !hash.test(prior.manifestDigest) ||
      !hash.test(prior.evidenceDigest) ||
      prior.kind !== kind ||
      !["prepared", "started", "verified"].includes(prior.stage)
    )
      throw refuse();
    return { paths, prior };
  }

  /** Historical and same-operation lookups authenticate both copies and
   * their anchored checkpoint. Absence is distinct from torn evidence.
   * Call under the maintenance lock; a started stage is not permission to
   * retry an effect. */
  async readMaintenanceStage(
    operation: string,
    kind: MaintenanceStage["kind"] = "backup",
  ): Promise<MaintenanceStage | undefined> {
    const latest = await this.verify();
    const { prior } = await this.readStageCopies(
      operation,
      kind,
      await this.key(),
    );
    if (prior) planDenialReplay(prior.checkpoint, latest);
    const current = await this.verify();
    if (current.head !== latest.head || current.sequence !== latest.sequence)
      throw refuse();
    return prior;
  }

  async advanceMaintenanceStage(next: MaintenanceStage): Promise<void> {
    const latest = await this.verify();
    const key = await this.key();
    planDenialReplay(next.checkpoint, latest);
    if (
      next.format !== 1 ||
      next.fence.mode !== "closed" ||
      next.fence.deployment !== latest.deployment ||
      !uuid.test(next.fence.operation) ||
      !hash.test(next.manifestDigest) ||
      !hash.test(next.evidenceDigest) ||
      next.checkpoint.head !== latest.head ||
      !["backup", "restore", "update", "rollback"].includes(next.kind)
    )
      throw refuse();
    const { paths, prior } = await this.readStageCopies(
      next.fence.operation,
      next.kind,
      key,
    );
    if (!prior) {
      if (next.stage !== "prepared") throw refuse();
    } else {
      if (
        prior.format !== next.format ||
        bytes(prior.fence) !== bytes(next.fence) ||
        bytes(prior.checkpoint) !== bytes(next.checkpoint) ||
        prior.kind !== next.kind ||
        prior.manifestDigest !== next.manifestDigest ||
        prior.takenAt !== next.takenAt ||
        !(
          (prior.stage === "prepared" &&
            next.stage === "started" &&
            prior.evidenceDigest === next.evidenceDigest) ||
          (prior.stage === "started" && next.stage === "verified")
        )
      )
        throw refuse();
    }
    const signed = {
      ...next,
      mac: authenticate(key, "maintenance-stage-v1", next),
    };
    await this.writeCopies(paths, signed);
    // Beside a running broker there is no lock to capture under: two processes
    // would number the same copy. The broker finds this record by itself.
    if (
      next.kind === "backup" &&
      next.stage === "verified" &&
      next.takenAt === undefined
    )
      await this.captureLocked();
  }

  /** The proof an opening was attempted with, or undefined if none was. */
  async readPromotion(operation: string): Promise<PromotionRecord | undefined> {
    if (!uuid.test(operation)) throw refuse();
    await this.verify();
    const { text } = await this.readCopies("promotion-" + operation + ".json");
    if (text === undefined) return undefined;
    const { mac, ...prior } = JSON.parse(text) as PromotionRecord & {
      mac: string;
    };
    if (
      !equal(mac, authenticate(await this.key(), "promotion-v1", prior)) ||
      prior.format !== 1 ||
      prior.fence.mode !== "closed" ||
      prior.fence.operation !== operation ||
      prior.fence.deployment !== this.paths.deployment ||
      !hash.test(prior.evidenceDigest)
    )
      throw refuse();
    return prior;
  }

  /** Record before enabling any login. While the gate is still closed a repeat
   * is allowed and re-proves everything, including falling back from a
   * candidate to the untouched original database. */
  async recordPromotion(next: PromotionRecord): Promise<string> {
    const latest = await this.verify();
    const prior = await this.readPromotion(next.fence.operation);
    if (
      latest.pending.size ||
      next.format !== 1 ||
      next.fence.mode !== "closed" ||
      next.fence.deployment !== latest.deployment ||
      next.checkpoint.head !== latest.head ||
      next.checkpoint.sequence !== latest.sequence ||
      !hash.test(next.evidenceDigest) ||
      (prior && bytes(prior.fence) !== bytes(next.fence))
    )
      throw refuse();
    const { paths } = await this.readCopies(
      "promotion-" + next.fence.operation + ".json",
    );
    await this.writeCopies(paths, {
      ...next,
      mac: authenticate(await this.key(), "promotion-v1", next),
    });
    return digest(next);
  }

  /** Explicit recovery only, once every process that could write is gone. The
   * lock goes only if both copies and the anchor agree, so nothing was torn. */
  async removeAbandonedWriterLock(): Promise<boolean> {
    const lock = join(this.paths.primary, "writer.lock");
    try {
      await lstat(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    await this.read(await this.key());
    await rmdir(lock);
    await syncDirectory(this.paths.primary);
    return true;
  }

  // Exclusive writer directory survives a process crash. Never clear stale
  // locks automatically; reconciliation must prove the two copies agree.
  async append(action: JournalAction): Promise<JournalCheckpoint> {
    // Bare assertions never establish an abort. The trusted original-DB
    // reconciliation adapter supplies a distinct exact proof record.
    if (action.kind === "aborted") throw refuse();
    const lock = join(this.paths.primary, "writer.lock");
    const key = await this.key();
    await mkdir(lock, { mode: 0o700 });
    await syncDirectory(this.paths.primary);
    let complete = false;
    try {
      const prior = await this.read(key);
      const body: RecordBody = {
        format: 1,
        deployment: prior.deployment,
        sequence: prior.sequence + 1,
        previous: prior.head,
        action,
      };
      const row = { ...body, mac: authenticate(key, "record", body) };
      const state = verifyRecords(
        [...prior.records, row],
        prior.deployment,
        key,
      );
      for (const root of [this.paths.primary, this.paths.independent]) {
        const path = join(root, "journal.ndjson");
        const handle = await open(
          path,
          constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
        );
        try {
          await handle.writeFile(bytes(row) + "\n");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory(dirname(path));
      }
      const checkpoint = {
        deployment: state.deployment,
        sequence: state.sequence,
        head: state.head,
        ceiling: state.ceiling,
      };
      await writeState(join(this.paths.independent, "anchor.json"), {
        ...checkpoint,
        mac: authenticate(key, "anchor", checkpoint),
      });
      await this.read(key);
      complete = true;
      await this.captureLocked();
      return checkpoint;
    } finally {
      if (complete) {
        await rmdir(lock);
        await syncDirectory(this.paths.primary);
      }
    }
  }
}

/** This exact point is in this journal. Says nothing about pending work. */
function assertCheckpoint(
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
) {
  if (
    snapshot.deployment !== latest.deployment ||
    !Number.isSafeInteger(snapshot.sequence) ||
    snapshot.sequence < 1 ||
    snapshot.sequence > latest.sequence ||
    digest(latest.records[snapshot.sequence - 1]) !== snapshot.head ||
    snapshot.ceiling !==
      latest.records
        .slice(0, snapshot.sequence)
        .reduce(
          (n, r) => (r.action.kind === "reserve" ? r.action.ceiling : n),
          0,
        )
  )
    throw refuse();
}

// No grant replay. Unknown/pending intent or checkpoint mismatch refuses
// promotion. Transfers and permanent closures need separately authorized appliers.
export function planDenialReplay(
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
) {
  if (latest.pending.size) throw refuse();
  assertCheckpoint(snapshot, latest);
  const pendingAtSnapshot = new Set<string>();
  for (const { action } of latest.records.slice(0, snapshot.sequence)) {
    if (action.kind === "intent") pendingAtSnapshot.add(action.op);
    else if (
      action.kind === "committed" ||
      action.kind === "receipt-committed" ||
      action.kind === "receipt-aborted" ||
      action.kind === "aborted"
    )
      pendingAtSnapshot.delete(action.op);
  }
  if (pendingAtSnapshot.size) throw refuse();
  return {
    denies: latest.committed.filter((r) => r.sequence > snapshot.sequence),
    generationFloor: latest.ceiling,
  };
}

/** Only synthetic/initial provisioning may create a first reservation; never
 * reconstruct a missing journal from a database or a backup. */
export async function initializeAuthorityJournal(
  paths: JournalPaths,
  key: Uint8Array,
  ceiling: number,
  { queueInitialSnapshot = false } = {},
) {
  await validatePaths(paths);
  if (key.length !== 32 || !stamp(ceiling) || !uuid.test(paths.deployment))
    throw refuse();
  const body: RecordBody = {
    format: 1,
    deployment: paths.deployment,
    sequence: 1,
    previous: zero,
    action: { kind: "reserve", ceiling },
  };
  const row = { ...body, mac: authenticate(key, "record", body) };
  const checkpoint = {
    deployment: paths.deployment,
    sequence: 1,
    head: digest(row),
    ceiling,
  };
  for (const [path, content] of [
    [join(paths.independent, "key"), Buffer.from(key)],
    [join(paths.primary, "journal.ndjson"), Buffer.from(bytes(row) + "\n")],
    [join(paths.independent, "journal.ndjson"), Buffer.from(bytes(row) + "\n")],
    [
      join(paths.independent, "anchor.json"),
      Buffer.from(
        bytes({ ...checkpoint, mac: authenticate(key, "anchor", checkpoint) }) +
          "\n",
      ),
    ],
  ] as const) {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(dirname(path));
  }
  if (queueInitialSnapshot && paths.snapshot) {
    // The first opening can finish while the broker is still stopped. Make the
    // first copy durable under the same lock as an append, before opening.
    const lock = join(paths.primary, "writer.lock");
    await mkdir(lock, { mode: 0o700 });
    await syncDirectory(paths.primary);
    try {
      await queueSnapshot(
        paths.snapshot.keyFile,
        paths.independent,
        paths.deployment,
        await captureJournal(paths.independent),
      );
      await syncDirectory(paths.independent);
    } finally {
      await rmdir(lock);
      await syncDirectory(paths.primary);
    }
  }
  return checkpoint;
}
export const newAuthorityOperation = randomUUID;

/** A maintenance retry may find reservations it made itself. Nothing else may
 * have been recorded since the earlier attempt's checkpoint. */
export function onlyReservationsSince(
  earlier: JournalCheckpoint,
  latest: VerifiedJournal,
): boolean {
  if (
    latest.pending.size === 0 &&
    earlier.sequence === latest.sequence &&
    earlier.head === latest.head
  )
    return true;
  planDenialReplay(earlier, latest);
  return latest.records
    .slice(earlier.sequence)
    .every((record) => record.action.kind === "reserve");
}

const replacedNote = "replaced.json";
/** The second folder alone: it holds the key, a copy and the anchor. */
export type SurvivingJournal = {
  latest: VerifiedJournal;
  /** One record was written but never confirmed when the Mac stopped. */
  unconfirmed: boolean;
  changedAt: Date;
  /** The record of one shared backup, or undefined if this journal never saw it. */
  stage(operation: string): Promise<MaintenanceStage | undefined>;
  /** Throws unless this journal signed exactly this backup's baseline. */
  verifyBaseline(signed: AuthenticatedBaseline, manifestDigest: string): void;
};

/**
 * Read-only, for a restore whose original database is gone (#1256). The live
 * reader refuses anything but two identical copies; here the primary is lost.
 * A record reaches this folder before anything it allows can happen, and its
 * anchor last, so a power cut leaves at most one signed record too many.
 */
export async function readSurvivingJournal(
  folder: string,
): Promise<SurvivingJournal> {
  await privateRoot(folder);
  try {
    await lstat(join(folder, replacedNote));
    throw new Error(
      "That journal was already used for a restore and has been replaced. Use the journal of the installation that replaced it.",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = await privateFile(join(folder, "key"));
  if (key.length !== 32) throw refuse();
  const path = join(folder, "journal.ndjson");
  // Whatever follows the last newline was never completely written.
  const lines = (await privateFile(path)).toString("utf8").split("\n");
  const records = lines
    .slice(0, -1)
    .map((line) => JSON.parse(line) as JournalRecord);
  const { mac, ...anchor } = JSON.parse(
    (await privateFile(join(folder, "anchor.json"))).toString("utf8"),
  ) as Anchor;
  if (
    !keys(anchor, ["deployment", "sequence", "head", "ceiling"]) ||
    !equal(mac, authenticate(key, "anchor", anchor)) ||
    records.length < anchor.sequence ||
    records.length > anchor.sequence + 1
  )
    throw refuse();
  const anchored = verifyRecords(
    records.slice(0, anchor.sequence),
    anchor.deployment,
    key,
  );
  if (anchored.head !== anchor.head || anchored.ceiling !== anchor.ceiling)
    throw refuse();
  const latest = verifyRecords(records, anchor.deployment, key);
  return {
    latest,
    unconfirmed: records.length > anchor.sequence,
    changedAt: (await lstat(path)).mtime,
    async stage(operation) {
      if (!uuid.test(operation)) throw refuse();
      let text: string;
      try {
        text = (
          await privateFile(join(folder, `maintenance-${operation}.json`))
        ).toString("utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
      const { mac: signed, ...stage } = JSON.parse(text) as SignedStage;
      if (
        !equal(signed, authenticate(key, "maintenance-stage-v1", stage)) ||
        stage.format !== 1 ||
        stage.kind !== "backup" ||
        stage.fence.operation !== operation ||
        stage.fence.deployment !== latest.deployment
      )
        throw refuse();
      assertCheckpoint(stage.checkpoint, latest);
      return stage;
    },
    verifyBaseline(signed, manifestDigest) {
      const { mac: own, ...baseline } = signed;
      if (
        baseline.format !== 1 ||
        baseline.manifestDigest !== manifestDigest ||
        baseline.fence.deployment !== latest.deployment ||
        !equal(own, authenticate(key, "canonical-baseline-v1", baseline))
      )
        throw refuse();
      assertCheckpoint(baseline.checkpoint, latest);
    },
  };
}

/** After the replacement opened: a later restore of an old backup must not read
 * this journal as if nothing had been decided since. */
export const markJournalReplaced = (folder: string, by: string) =>
  writeState(join(folder, replacedNote), {
    format: 1,
    replacedBy: by,
    at: new Date().toISOString(),
  });

/** One change as the journal recorded it: all of it was made, or none of it. */
export type LaterChange = {
  /** The database's own receipt is in the journal. Without it nobody knows. */
  confirmed: boolean;
  actions: {
    action: ExactAuthorityAction;
    /** The number it took, or the one before it when it was never confirmed. */
    generation: number;
  }[];
};
/** Every removal, role change and closed account since a backup, oldest first.
 * One that was never confirmed counts as done: access is only ever taken away.
 * Only a permanent closure needs the confirmation, because it can't be undone. */
export function changesSince(
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
): LaterChange[] {
  assertCheckpoint(snapshot, latest);
  const later = latest.records
    .slice(snapshot.sequence)
    .map(({ action }) => action);
  const aborted = new Set(
    later.flatMap((a) => (a.kind === "receipt-aborted" ? [a.op] : [])),
  );
  const changes: LaterChange[] = [];
  for (const action of later) {
    if (action.kind !== "intent" || aborted.has(action.op)) continue;
    // The older "closure" record, which no release has ever written. A real
    // one is the owner's removal, together with everyone else's (#286).
    if (action.denial.kind !== "exact-actions") throw refuse();
    const proof = later.find(
      (a) => a.kind === "receipt-committed" && a.op === action.op,
    );
    const receipts =
      proof?.kind === "receipt-committed" ? proof.proof.receipts : undefined;
    changes.push({
      confirmed: receipts !== undefined,
      actions: action.denial.actions.map((exact, index) => ({
        action: exact,
        generation: receipts?.[index]?.generation ?? exact.generation,
      })),
    });
  }
  return changes;
}

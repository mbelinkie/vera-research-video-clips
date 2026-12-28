/** Local-only typed transport and conservative deployment binding. No provider
 * calls happen at construction or during ordinary panel polling. */
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  PilotQueueCancelSchema,
  PilotQueueListSchema,
  PilotQueueCancelResultSchema,
  type PilotQueueCancel,
  type PilotQueueList,
  type PilotQueueCancelResult,
  MemberEmailSchema,
} from "../../packages/contracts/src/index.ts";
import {
  PeoplePortRefusal,
  parsePeopleTarget,
  reconcileRoster,
  runPeopleSteps,
  type AccountRow,
  type AccessRow,
  type MembershipRow,
  type Goal,
  type KnownLayer,
  type Layer,
  type PeopleObservation,
  type PeoplePort,
  type SubjectTarget,
} from "./people.ts";
import {
  privateText,
  type PeopleStore,
  MemoryPeopleJournal,
} from "./people-journal.ts";

const refusal = (
  reason: "unverified" | "conflict" | "protected" = "unverified",
): never => {
  throw new PeoplePortRefusal(reason);
};
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
const hash = (v: unknown) =>
  createHash("sha256").update(canonical(v)).digest("hex");
const id = z.string().regex(/^[a-f0-9]{32}$/u);
const uuid = z.uuid();
const projectSchema = z
  .array(z.object({ id: uuid, name: z.string().max(512) }))
  .max(1000);
const memberSchema = z
  .array(
    z.strictObject({
      subject: z.string(),
      identity: z.string(),
      role: z.enum([
        "owner",
        "administrator",
        "editor",
        "researcher",
        "viewer",
      ]),
      version: z.number().int().positive(),
    }),
  )
  .max(10000);
const catalogSchema = z.strictObject({
  subject: z.string(),
  userId: uuid.nullable(),
  generation: z.number().int().nonnegative(),
  disabled: z.boolean(),
  role: z
    .enum(["owner", "administrator", "editor", "researcher", "viewer"])
    .nullable(),
  version: z.number().int().positive().nullable(),
  otherMemberships: z.number().int().nonnegative(),
  protected: z.boolean(),
  canStartProjects: z.boolean().optional(),
  removalInventory: z
    .array(
      z.strictObject({
        projectId: uuid,
        name: z.string(),
        kind: z.enum(["personal", "shared"]),
        state: z.enum(["active", "archived", "closed"]),
        role: z.enum([
          "owner",
          "administrator",
          "editor",
          "researcher",
          "viewer",
        ]),
        version: z.number().int().positive(),
      }),
    )
    .optional(),
  pending: z.boolean(),
  revision: z.string().max(256),
});
type CatalogState = z.infer<typeof catalogSchema>;
type Project = z.infer<typeof projectSchema>[number];
const policySchema = z.looseObject({
  id: uuid,
  decision: z.literal("allow"),
  name: z.string().min(1),
  precedence: z.number().int().nonnegative(),
  include: z
    .array(
      z.strictObject({
        email: z.strictObject({
          email: z.string().refine((v) => {
            const parsed = MemberEmailSchema.safeParse(v);
            return parsed.success && parsed.data === v;
          }),
        }),
      }),
    )
    .min(1),
  exclude: z.array(z.unknown()).max(0),
  require: z.array(z.unknown()).max(0),
});
type Policy = z.infer<typeof policySchema>;
const writable = new Set([
  "decision",
  "name",
  "precedence",
  "include",
  "exclude",
  "require",
  "session_duration",
  "approval_required",
  "approval_groups",
  "isolation_required",
  "purpose_justification_required",
  "purpose_justification_prompt",
  "mfa_config",
  "connection_rules",
]);
const metadata = new Set([
  "id",
  "created_at",
  "updated_at",
  "account_id",
  "policy_resolution_account_id",
]);
export function emailPolicy(
  raw: unknown,
  policyId: string,
  accountId: string,
): Policy {
  const p = policySchema.parse(raw);
  if (
    p.id !== policyId ||
    (p.account_id !== undefined && p.account_id !== accountId) ||
    (p.policy_resolution_account_id != null &&
      p.policy_resolution_account_id !== accountId) ||
    Object.keys(p).some((k) => !writable.has(k) && !metadata.has(k)) ||
    new Set(p.include.map((i) => i.email.email)).size !== p.include.length
  )
    refusal();
  return p;
}
export function policyUpdate(
  p: Policy,
  email: string,
  desired: "present" | "absent",
) {
  const include =
    desired === "present"
      ? [...p.include, { email: { email } }]
      : p.include.filter((i) => i.email.email !== email);
  if (!include.length) refusal("protected");
  return {
    ...Object.fromEntries(Object.entries(p).filter(([k]) => writable.has(k))),
    include,
  };
}
const accountSchema = z.object({
  Username: z.string().min(1).max(128),
  Enabled: z.boolean(),
  UserStatus: z.enum(["CONFIRMED", "FORCE_CHANGE_PASSWORD", "RESET_REQUIRED"]),
  UserLastModifiedDate: z.union([z.string(), z.number()]),
  Attributes: z.array(z.object({ Name: z.string(), Value: z.string() })),
});
type Account = AccountRow & { revision: string };
function accountRow(raw: unknown, issuer: string): Account {
  const a = accountSchema.parse(raw);
  const attr = (name: string) => {
    const values = a.Attributes.filter((x) => x.Name === name);
    if (values.length !== 1) return refusal();
    return values[0]!.Value;
  };
  const subject = "cognito:" + issuer + "#" + uuid.parse(attr("sub"));
  return {
    email: MemberEmailSchema.parse(attr("email")),
    identity: a.Username,
    subject,
    enabled: a.Enabled,
    pendingPassword: a.UserStatus !== "CONFIRMED",
    revision: hash([
      a.Username,
      subject,
      a.Enabled,
      a.UserStatus,
      a.UserLastModifiedDate,
      attr("email"),
    ]),
  };
}
export type PeopleBinding = {
  issuer: string;
  publicOrigin: string;
  audience: string;
  producerSubject: string;
  awsAccount: string;
  pool: string;
  region: string;
  cfAccount: string;
  app: string;
  policy: string;
  deployment: string;
  soleWriter: boolean;
};
export function peopleBinding(env: Record<string, string>): PeopleBinding {
  const issuer = z.string().parse(env.COGNITO_ISSUER);
  const match =
    /^https:\/\/cognito-idp\.([a-z0-9-]+)\.amazonaws\.com\/([a-z0-9-]+_[A-Za-z0-9]+)$/u.exec(
      issuer,
    );
  if (!match || !match[2]!.startsWith(match[1]! + "_")) return refusal();
  const publicOrigin = z.string().parse(env.BROWSER_PUBLIC_ORIGIN);
  const origin = new URL(publicOrigin);
  if (
    origin.origin !== publicOrigin ||
    origin.protocol !== "https:" ||
    origin.port ||
    origin.username ||
    origin.password ||
    origin.hostname.includes("*")
  )
    refusal();
  const audience = z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .parse(env.CF_ACCESS_AUD);
  const producerSubject = z.string().parse(env.PILOT_PEOPLE_PRODUCER_SUBJECT);
  if (
    !producerSubject.startsWith("cognito:" + issuer + "#") ||
    !uuid.safeParse(producerSubject.slice(issuer.length + 9)).success
  )
    refusal();
  const awsAccount = z
    .string()
    .regex(/^\d{12}$/u)
    .parse(env.PILOT_PEOPLE_AWS_ACCOUNT);
  const cfAccount = id.parse(env.PILOT_PEOPLE_CF_ACCOUNT);
  const app = uuid.parse(env.PILOT_PEOPLE_CF_APP);
  const policy = uuid.parse(env.PILOT_PEOPLE_CF_POLICY);
  const deployment = hash([
    issuer,
    publicOrigin,
    audience,
    producerSubject,
    awsAccount,
    cfAccount,
    app,
    policy,
  ]);
  return {
    issuer,
    publicOrigin,
    audience,
    producerSubject,
    awsAccount,
    cfAccount,
    app,
    policy,
    region: match[1]!,
    pool: match[2]!,
    deployment,
    soleWriter: env.PILOT_PEOPLE_SOLE_WRITER === "yes",
  };
}
type JsonObject = Record<string, unknown>;
export interface PeopleTransport {
  cloudflare(
    method: "GET" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<unknown>;
  aws(
    service: "sts" | "cognito-idp",
    action: string,
    input: JsonObject,
  ): Promise<unknown>;
  catalog(input: JsonObject): Promise<unknown>;
}
const object = z.record(z.string(), z.unknown());
const exec = promisify(execFile);
async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) return refusal();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 2 * 1024 * 1024) return refusal();
      parts.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Dedicated server-to-server client for the configured loopback operator. */
export async function requestPeopleCatalog(
  port: number,
  operatorToken: string,
  input: JsonObject,
  path:
    | "/__operator/people"
    | "/__operator/transcription-queue" = "/__operator/people",
): Promise<unknown> {
  try {
    const body = JSON.stringify(input);
    return await new Promise<unknown>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          signal: AbortSignal.timeout(15000),
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "x-vera-people-token": operatorToken,
          },
        },
        (response) => {
          void (async () => {
            try {
              if (response.statusCode === 403) return refusal("protected");
              if (response.statusCode === 409) return refusal("conflict");
              if (response.statusCode !== 200) return refusal();
              const chunks: Buffer[] = [];
              let size = 0;
              for await (const chunk of response) {
                const bytes = Buffer.from(chunk);
                size += bytes.length;
                if (size > 2 * 1024 * 1024) return refusal();
                chunks.push(bytes);
              }
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (error) {
              reject(error);
            } finally {
              response.destroy();
            }
          })();
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  } catch (error) {
    if (error instanceof PeoplePortRefusal) throw error;
    return refusal();
  }
}
export interface QueueProvider {
  list(): Promise<PilotQueueList>;
  cancel(input: PilotQueueCancel): Promise<PilotQueueCancelResult>;
}

export async function localQueueProvider(
  env: Record<string, string>,
): Promise<QueueProvider> {
  if (env.PILOT_INVITED_TRANSCRIPTION_ENABLED !== "true") return refusal();
  const binding = peopleBinding(env);
  const path = z.string().parse(env.PILOT_PEOPLE_TOKEN_FILE);
  if (!isAbsolute(path)) return refusal();
  const token = (await privateText(path, 256)).trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/u.test(token)) return refusal();
  const port = z.coerce
    .number()
    .int()
    .min(1024)
    .max(65535)
    .parse(env.OPERATOR_PORT ?? "43114");
  const send = (input: JsonObject) =>
    requestPeopleCatalog(
      port,
      token,
      {
        ...input,
        issuer: binding.issuer,
        publicOrigin: binding.publicOrigin,
        audience: binding.audience,
        producerSubject: binding.producerSubject,
      },
      "/__operator/transcription-queue",
    );
  return {
    async list() {
      return PilotQueueListSchema.parse(await send({ action: "list" }));
    },
    async cancel(input) {
      return PilotQueueCancelResultSchema.parse(
        await send({
          action: "cancel",
          ...PilotQueueCancelSchema.parse(input),
        }),
      );
    },
  };
}

/** Only explicitly configured private credentials, never tunnel credentials or
 * browser cookies. AWS CLI reads an existing named profile. Its JSON input is
 * in an owner-private ephemeral file, not process arguments or stderr. */
export async function localPeopleTransport(
  env: Record<string, string>,
  binding: PeopleBinding,
): Promise<PeopleTransport> {
  const privatePath = (key: string) => {
    const path = z.string().parse(env[key]);
    if (!isAbsolute(path)) return refusal();
    return path;
  };
  const cfToken = (
    await privateText(privatePath("PILOT_PEOPLE_CF_TOKEN_FILE"), 4096)
  ).trim();
  const operatorToken = (
    await privateText(privatePath("PILOT_PEOPLE_TOKEN_FILE"), 4096)
  ).trim();
  if (
    !/^[A-Za-z0-9_-]{20,512}$/u.test(cfToken) ||
    !/^[A-Za-z0-9_-]{43,128}$/u.test(operatorToken)
  )
    refusal();
  const profile = z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/u)
    .parse(env.PILOT_PEOPLE_AWS_PROFILE);
  const awsPath = privatePath("PILOT_PEOPLE_AWS_CLI");
  const port = z.coerce
    .number()
    .int()
    .min(1024)
    .max(65535)
    .parse(env.OPERATOR_PORT ?? "43114");
  return {
    async cloudflare(method, path, body) {
      try {
        const base =
          "/accounts/" + binding.cfAccount + "/access/apps/" + binding.app;
        if (!(path === base || path.startsWith(base + "/policies")))
          return refusal();
        return await responseJson(
          await fetch("https://api.cloudflare.com/client/v4" + path, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(15000),
            headers: {
              authorization: "Bearer " + cfToken,
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
      } catch {
        return refusal();
      }
    },
    async aws(service, action, input) {
      const dir = await mkdtemp(join(tmpdir(), "vera-people-"));
      try {
        const file = join(dir, "input.json");
        await writeFile(file, JSON.stringify(input), {
          mode: 0o600,
          flag: "wx",
        });
        const result = await exec(
          awsPath,
          [
            service,
            action,
            "--cli-input-json",
            "file://" + file,
            "--profile",
            profile,
            "--region",
            binding.region,
            "--output",
            "json",
            "--no-cli-pager",
            "--no-paginate",
          ],
          {
            timeout: 20000,
            maxBuffer: 2 * 1024 * 1024,
            env: {
              HOME: homedir(),
              PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
              AWS_PAGER: "",
              AWS_CLI_AUTO_PROMPT: "off",
              AWS_RETRY_MODE: "standard",
              AWS_MAX_ATTEMPTS: "1",
              AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true",
              AWS_EC2_METADATA_DISABLED: "true",
            },
          },
        );
        return result.stdout.trim() ? JSON.parse(result.stdout) : {};
      } catch {
        return refusal();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async catalog(input) {
      return requestPeopleCatalog(port, operatorToken, {
        ...input,
        issuer: binding.issuer,
        publicOrigin: binding.publicOrigin,
        audience: binding.audience,
      });
    },
  };
}
const known = (
  state: "present" | "absent",
  revision: string,
  identity: string | null,
  subject: string | null,
  role: KnownLayer["role"],
  removalConfirmed = state === "absent",
): KnownLayer => ({
  state,
  revision,
  identity,
  subject,
  role,
  removalConfirmed,
  operationProof: null,
});
const unknown = { state: "unknown" } as const;
const envelope = z.object({
  success: z.literal(true),
  result: z.unknown(),
  result_info: z
    .object({
      page: z.number().int(),
      total_pages: z.number().int().nonnegative(),
    })
    .optional(),
});
export class ProviderPeoplePort implements PeoplePort {
  constructor(
    readonly binding: PeopleBinding,
    private readonly transport: PeopleTransport,
    private readonly journal: PeopleStore,
    private readonly goal: Goal,
    /** A removal covers the whole account. It works through any project the
     * Administrator owns, with the revision they saw beside its list (#944). */
    private readonly removal?: { through: string; revision: string | null },
  ) {}
  private get cfPath() {
    return (
      "/accounts/" + this.binding.cfAccount + "/access/apps/" + this.binding.app
    );
  }
  private async policy(): Promise<Policy> {
    const app = object.parse(
      envelope.parse(await this.transport.cloudflare("GET", this.cfPath))
        .result,
    );
    const hostname = new URL(this.binding.publicOrigin).hostname;
    if (
      app.id !== this.binding.app ||
      app.aud !== this.binding.audience ||
      app.domain !== hostname ||
      app.type !== "self_hosted"
    )
      return refusal();
    // Refuse alternate domains, paths or reusable/broad policies rather than
    // assuming that a single policy represents all possible access.
    if (
      app.destinations !== undefined &&
      (!Array.isArray(app.destinations) ||
        app.destinations.length !== 1 ||
        object.parse(app.destinations[0]).uri !== hostname)
    )
      return refusal();
    if (
      app.self_hosted_domains !== undefined &&
      (!Array.isArray(app.self_hosted_domains) ||
        app.self_hosted_domains.length !== 1 ||
        app.self_hosted_domains[0] !== hostname)
    )
      return refusal();
    const all: unknown[] = [];
    for (let page = 1; page <= 20; page++) {
      const result = envelope.parse(
        await this.transport.cloudflare(
          "GET",
          this.cfPath + "/policies?page=" + page + "&per_page=50",
        ),
      );
      all.push(...z.array(z.unknown()).max(50).parse(result.result));
      if (
        !result.result_info ||
        result.result_info.page !== page ||
        result.result_info.total_pages > 20
      )
        return refusal();
      if (page >= result.result_info.total_pages) break;
      if (page === 20) return refusal();
    }
    if (all.length !== 1) return refusal();
    const p = emailPolicy(all[0], this.binding.policy, this.binding.cfAccount);
    if (
      Array.isArray(app.policies) &&
      (app.policies.length !== 1 || object.parse(app.policies[0]).id !== p.id)
    )
      return refusal();
    return p;
  }
  private async aws(action: string, input: JsonObject) {
    return this.transport.aws("cognito-idp", action, {
      UserPoolId: this.binding.pool,
      ...input,
    });
  }
  private async accounts(): Promise<Account[]> {
    const who = z
      .object({ Account: z.string(), Arn: z.string() })
      .parse(await this.transport.aws("sts", "get-caller-identity", {}));
    if (
      who.Account !== this.binding.awsAccount ||
      !who.Arn.startsWith("arn:aws:") ||
      who.Arn.split(":")[4] !== who.Account
    )
      return refusal();
    const pool = z
      .object({
        UserPool: z.object({
          Id: z.string(),
          Arn: z.string(),
          AdminCreateUserConfig: z.object({
            AllowAdminCreateUserOnly: z.literal(true),
          }),
        }),
      })
      .parse(await this.aws("describe-user-pool", {})).UserPool;
    if (
      pool.Id !== this.binding.pool ||
      pool.Arn !==
        "arn:aws:cognito-idp:" +
          this.binding.region +
          ":" +
          this.binding.awsAccount +
          ":userpool/" +
          pool.Id
    )
      return refusal();
    const result: Account[] = [];
    const tokens = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < 100; page++) {
      const data = z
        .object({
          Users: z.array(z.unknown()).max(60),
          PaginationToken: z.string().min(1).max(4096).optional(),
        })
        .parse(
          await this.aws("list-users", {
            Limit: 60,
            ...(token ? { PaginationToken: token } : {}),
          }),
        );
      result.push(...data.Users.map((x) => accountRow(x, this.binding.issuer)));
      token = data.PaginationToken;
      if (!token) {
        if (
          new Set(result.map((a) => a.identity)).size !== result.length ||
          new Set(result.map((a) => a.subject)).size !== result.length
        )
          return refusal();
        if (
          !result.some(
            (a) => a.subject === this.binding.producerSubject && a.enabled,
          )
        )
          return refusal();
        return result;
      }
      if (tokens.has(token)) return refusal();
      tokens.add(token);
    }
    return refusal();
  }
  async projects(): Promise<Project[]> {
    return projectSchema.parse(
      await this.transport.catalog({ action: "projects" }),
    );
  }
  private async roster(projectId: string): Promise<MembershipRow[]> {
    const rows = memberSchema.parse(
      await this.transport.catalog({ action: "roster", projectId }),
    );
    if (
      !rows.some(
        (m) => m.subject === this.binding.producerSubject && m.role === "owner",
      )
    )
      return refusal("protected");
    return rows;
  }
  private async inspect(
    projectId: string,
    subject: string,
  ): Promise<CatalogState> {
    const c = catalogSchema.parse(
      await this.transport.catalog({ action: "inspect", projectId, subject }),
    );
    if (c.subject !== subject) return refusal();
    return c;
  }
  async list(projectId: string) {
    const [policy, accounts, members] = await Promise.allSettled([
      this.policy(),
      this.accounts(),
      this.roster(projectId),
    ]);
    const p = policy.status === "fulfilled" ? policy.value : null;
    const a = accounts.status === "fulfilled" ? accounts.value : null;
    const m = members.status === "fulfilled" ? members.value : null;
    const roster = reconcileRoster(
      {
        complete: !!p,
        rows:
          p?.include.map((i) => ({
            email: i.email.email,
            identity: i.email.email,
          })) ?? [],
      },
      { complete: !!a, rows: a?.map(({ revision: _, ...row }) => row) ?? [] },
      { complete: !!m, rows: m ?? [] },
    );
    return {
      ...roster,
      rows: await Promise.all(
        roster.rows.map(async (row) => {
          if (!row.subject || !row.email || row.conflict || !p || !a || !m)
            return row;
          if (row.subject === this.binding.producerSubject)
            return { ...row, canStartProjects: true };
          try {
            const state = await this.inspect(projectId, row.subject);
            const inventory = state.removalInventory;
            // Once they are shut out, an invitation no longer stops a removal.
            if (
              inventory &&
              state.pending &&
              !state.disabled &&
              this.binding.soleWriter
            )
              row = { ...row, pendingInvitation: true };
            if (inventory && !state.pending && this.binding.soleWriter) {
              // Shutting them out leaves them an administrator of exactly the
              // projects that changed hands, until those rows are cleared.
              const what = (p: (typeof inventory)[number]) =>
                p.role === "owner"
                  ? "takeOver"
                  : state.disabled && p.role === "administrator"
                    ? "takenOver"
                    : "leave";
              const names = (which: ReturnType<typeof what>) =>
                inventory
                  .filter((p) => what(p) === which)
                  .map((p) => ({
                    name: p.name,
                    private: p.kind === "personal",
                  }));
              const takenOver = names("takenOver");
              row = {
                ...row,
                removal: {
                  revision: state.revision,
                  takeOver: names("takeOver"),
                  ...(takenOver.length ? { takenOver } : {}),
                  leave: names("leave"),
                },
              };
            }
            if (
              (row.accountStatus !== "enabled" &&
                row.accountStatus !== "pending-password") ||
              !state.userId ||
              state.disabled ||
              typeof state.canStartProjects !== "boolean"
            )
              return row;
            return {
              ...row,
              canStartProjects: state.canStartProjects,
              permissionRevision: this.binding.soleWriter
                ? state.revision
                : undefined,
            };
          } catch {
            return row;
          }
        }),
      ),
    };
  }
  async permission(
    projectId: string,
    email: string,
    subject: string,
    revision: string,
    canStartProjects: boolean,
  ) {
    if (!this.binding.soleWriter || subject === this.binding.producerSubject)
      return refusal("protected");
    await this.journal.exclusive(async () => {
      const records = await this.journal.records();
      if (
        records.some(
          (r) =>
            r.target.deployment === this.binding.deployment &&
            r.target.email === email &&
            (r.status === "pending" || r.status === "undoing"),
        )
      )
        return refusal("conflict");
      const accounts = await this.accounts();
      const matches = accounts.filter((a) => a.email === email);
      if (
        matches.length !== 1 ||
        matches[0]!.subject !== subject ||
        !matches[0]!.enabled
      )
        return refusal("conflict");
      const account = matches[0]!;
      const direct = object.parse(
        await this.aws("admin-get-user", { Username: account.identity }),
      );
      const checked = accountRow(
        { ...direct, Attributes: direct.UserAttributes },
        this.binding.issuer,
      );
      if (
        checked.revision !== account.revision ||
        checked.subject !== subject ||
        checked.email !== email
      )
        return refusal("conflict");
      const before = await this.inspect(projectId, subject);
      if (!before.userId || before.disabled || before.revision !== revision)
        return refusal("conflict");
      const changed = catalogSchema.parse(
        await this.transport.catalog({
          action: "permission",
          projectId,
          subject,
          role: "viewer",
          expectedRevision: revision,
          canStartProjects,
        }),
      );
      const after = await this.inspect(projectId, subject);
      if (
        changed.subject !== subject ||
        after.userId !== before.userId ||
        changed.canStartProjects !== canStartProjects ||
        after.canStartProjects !== canStartProjects ||
        changed.revision !== after.revision
      )
        return refusal("conflict");
    });
  }
  private async read(target: SubjectTarget) {
    const through =
      (this.goal === "remove" && this.removal?.through) || target.projectId;
    if (target.deployment !== this.binding.deployment)
      return refusal("conflict");
    if (!this.binding.soleWriter) return refusal("protected");
    const [policy, accounts, members] = await Promise.all([
      this.policy(),
      this.accounts(),
      this.roster(through),
    ]);
    const matches = accounts.filter((a) => a.email === target.email);
    if (matches.length > 1) return refusal("conflict");
    const producer = accounts.find(
      (a) => a.subject === this.binding.producerSubject,
    );
    if (
      !producer ||
      accounts.filter((a) => a.email === producer.email).length !== 1 ||
      target.email === producer.email
    )
      return refusal("protected");
    let account = matches[0];
    if (
      !account &&
      accounts.some((a) => a.identity.toLowerCase() === target.email)
    )
      return refusal("conflict");
    if (account) {
      const direct = object.parse(
        await this.aws("admin-get-user", { Username: account.identity }),
      );
      const checked = accountRow(
        { ...direct, Attributes: direct.UserAttributes },
        this.binding.issuer,
      );
      if (
        checked.subject !== account.subject ||
        checked.identity !== account.identity ||
        checked.email !== target.email ||
        checked.revision !== account.revision
      )
        return refusal("conflict");
      account = checked;
    }
    if (account?.subject === this.binding.producerSubject)
      return refusal("protected");
    // An orphan membership cannot safely be assigned to a new email/account.
    if (
      !account &&
      members.some((m) => !accounts.some((a) => a.subject === m.subject))
    )
      return refusal("conflict");
    const catalog = account
      ? await this.inspect(through, account.subject)
      : null;
    if (catalog?.protected && this.goal !== "remove")
      return refusal("protected");
    if (catalog?.pending) return refusal("protected");
    if (
      this.goal === "invite" &&
      target.canStartProjects &&
      catalog?.role &&
      catalog.canStartProjects !== true &&
      // Only before it starts: afterwards the permission may be taken away.
      !(await this.journal.load(target.operationId))
    )
      return refusal("conflict");
    if (!policy.include.some((i) => i.email.email === producer.email))
      return refusal("protected");
    const entry = policy.include.some((i) => i.email.email === target.email);
    const access = known(
      entry ? "present" : "absent",
      // Per-person revision: the shared list changes whenever anyone else is
      // invited or removed, which must not look like an outside change to
      // this person's pending operation. Concurrent writes are still caught
      // by the whole-policy re-read immediately before the PUT in apply().
      hash({ email: target.email, entry }),
      entry ? target.email : null,
      null,
      null,
    );
    const signedOut =
      account && !account.enabled
        ? await this.journal.confirmed(
            "signout:" + this.binding.deployment + ":" + account.subject,
            account.revision,
          )
        : false;
    const accountLayer = account
      ? known(
          account.enabled ? "present" : "absent",
          hash([account.revision, signedOut]),
          account.identity,
          account.subject,
          null,
          signedOut,
        )
      : known("absent", "no-account", null, null, null);
    if (this.goal === "invite" && account && !account.enabled) {
      const records = await this.journal.records();
      const tracked = records.some((r) => {
        if (
          r.target.deployment !== target.deployment ||
          r.target.email !== target.email ||
          r.target.projectId !== target.projectId
        )
          return false;
        // During an already journalled undo, a disabled-but-unconfirmed
        // account may be re-observed, but never enabled by that undo.
        if (r.target.operationId === target.operationId && r.undo.account)
          return true;
        const receipt =
          r.goal === "remove" && r.status === "complete"
            ? r.steps.account?.confirmed
            : r.goal === "invite" && r.status === "undone"
              ? r.undo.account?.confirmed
              : null;
        return (
          !!receipt &&
          receipt.subject === account!.subject &&
          receipt.identity === account!.identity &&
          receipt.revision === accountLayer.revision &&
          receipt.removalConfirmed &&
          catalog?.disabled === true
        );
      });
      if (!tracked) return refusal("protected");
    }
    // Removing an account ends every membership, so it is only finished when
    // none is left anywhere, whichever project it is seen through.
    const role =
      this.goal === "remove" && catalog
        ? catalog.disabled
          ? null
          : (catalog.role ?? catalog.removalInventory?.[0]?.role ?? null)
        : (catalog?.role ?? null);
    const finished =
      catalog?.disabled === true &&
      (this.goal !== "remove" ||
        (catalog.role === null && catalog.otherMemberships === 0));
    const membership =
      catalog && (catalog.userId || catalog.role)
        ? known(
            role ? "present" : "absent",
            // An invitation is about one membership. Its journal, older ones
            // included, compares only account, sign-in and membership numbers,
            // so a renamed project or another permission never blocks its Undo.
            this.goal === "remove"
              ? catalog.revision
              : catalog.revision.split(":").slice(0, 4).join(":"),
            catalog.userId,
            catalog.userId ? catalog.subject : null,
            role,
            finished,
          )
        : known(
            "absent",
            "no-catalog-user",
            null,
            null,
            null,
            this.goal === "remove" && !account,
          );
    const observation: PeopleObservation = {
      deployment: target.deployment,
      projectId: target.projectId,
      email: target.email,
      authority: "eligible",
      otherMemberships: catalog?.otherMemberships ?? 0,
      layers: { access, account: accountLayer, membership },
    };
    return { observation, policy, account, catalog, through };
  }
  async observe(target: SubjectTarget): Promise<PeopleObservation> {
    try {
      return (await this.read(target)).observation;
    } catch (e) {
      return {
        deployment: target.deployment,
        projectId: target.projectId,
        email: target.email,
        authority:
          e instanceof PeoplePortRefusal && e.reason !== "unverified"
            ? e.reason
            : "unknown",
        otherMemberships: 0,
        layers: { access: unknown, account: unknown, membership: unknown },
      };
    }
  }
  async apply(
    layer: Layer,
    target: SubjectTarget,
    desired: "present" | "absent",
    expected: PeopleObservation,
    mode: Goal | "undo",
  ): Promise<KnownLayer> {
    try {
      const { observation, policy, account, catalog, through } =
        await this.read(target);
      if (hash(observation) !== hash(expected)) return refusal("conflict");
      if (mode === "undo" && observation.otherMemberships !== 0)
        return refusal("protected");
      let createdSubject: string | undefined;
      if (layer === "access") {
        if (!this.binding.soleWriter) return refusal("protected");
        // The earlier observation includes relatively slow directory and
        // catalog checks. Re-read the policy immediately before the PUT.
        const currentPolicy = await this.policy();
        if (hash(currentPolicy) !== hash(policy)) return refusal("conflict");
        const payload = policyUpdate(currentPolicy, target.email, desired);
        const updated = envelope.parse(
          await this.transport.cloudflare(
            "PUT",
            this.cfPath + "/policies/" + this.binding.policy,
            payload,
          ),
        );
        emailPolicy(
          updated.result,
          this.binding.policy,
          this.binding.cfAccount,
        );
        const after = await this.policy();
        if (
          hash(
            Object.fromEntries(
              Object.entries(after).filter(([k]) => writable.has(k)),
            ),
          ) !== hash(payload)
        )
          return refusal("conflict");
      } else if (layer === "account") {
        if (desired === "present") {
          if (account) {
            // Exact immutable subject, never resend/reset or force an alias.
            await this.aws("admin-enable-user", { Username: account.identity });
          } else {
            const created = z.object({ User: z.unknown() }).parse(
              await this.aws("admin-create-user", {
                Username: target.email,
                UserAttributes: [{ Name: "email", Value: target.email }],
                DesiredDeliveryMediums: ["EMAIL"],
                ForceAliasCreation: false,
              }),
            );
            const user = accountRow(created.User, this.binding.issuer);
            if (user.email !== target.email || !user.enabled) return refusal();
            const direct = object.parse(
              await this.aws("admin-get-user", { Username: user.identity }),
            );
            const verified = accountRow(
              { ...direct, Attributes: direct.UserAttributes },
              this.binding.issuer,
            );
            if (
              verified.subject !== user.subject ||
              verified.email !== target.email ||
              !verified.enabled
            )
              return refusal();
            createdSubject = verified.subject;
          }
        } else {
          if (!account) return refusal();
          if (account.enabled)
            await this.aws("admin-disable-user", {
              Username: account.identity,
            });
          const disabled = (await this.accounts()).find(
            (a) =>
              a.subject === account.subject &&
              a.identity === account.identity &&
              a.email === target.email,
          );
          if (!disabled || disabled.enabled) return refusal();
          try {
            await this.aws("admin-user-global-sign-out", {
              Username: disabled.identity,
            });
            // Bind positive provider receipt to the post-signout observed revision.
            const after = (await this.accounts()).find(
              (a) =>
                a.subject === disabled.subject &&
                a.identity === disabled.identity &&
                a.email === target.email,
            );
            if (!after || after.enabled) return refusal();
            await this.journal.confirm(
              "signout:" + this.binding.deployment + ":" + after.subject,
              after.revision,
            );
          } catch {
            /* known disabled, remote confirmation still outstanding */
          }
        }
      } else {
        if (!account || !catalog) return refusal();
        const confirmed = this.removal?.revision;
        if (
          mode === "remove" &&
          !confirmed &&
          !catalog.disabled &&
          (catalog.role !== null || catalog.otherMemberships !== 0)
        )
          return refusal("conflict");
        const changed = catalogSchema.parse(
          await this.transport.catalog({
            action: desired === "present" ? "grant" : "remove",
            projectId: through,
            subject: account.subject,
            role: target.role,
            // Not the revision just read: someone may have started or joined a
            // project since the Administrator confirmed the list.
            expectedRevision:
              mode === "remove"
                ? (confirmed ?? catalog.revision)
                : catalog.revision,
            ...(mode === "remove" ? { wholeAccount: true } : {}),
            ...(desired === "present" && target.canStartProjects
              ? { canStartProjects: true }
              : {}),
          }),
        );
        if (
          changed.subject !== account.subject ||
          (desired === "present"
            ? changed.role !== target.role ||
              changed.disabled ||
              (target.canStartProjects === true &&
                changed.canStartProjects !== true)
            : changed.role !== null ||
              !changed.disabled ||
              (mode === "remove" && changed.otherMemberships !== 0))
        )
          return refusal();
      }
      const after = await this.read(target);
      const result = after.observation.layers[layer];
      if (result.state === "unknown") return refusal();
      if (
        layer === "account" &&
        ((account && result.subject !== account.subject) ||
          (createdSubject && result.subject !== createdSubject))
      )
        return refusal("conflict");
      return result;
    } catch (e) {
      if (e instanceof PeoplePortRefusal) throw e;
      return refusal();
    }
  }
}

export interface PeopleBackend {
  readonly deployment: string;
  projects(): Promise<Project[]>;
  list(projectId: string): Promise<ReturnType<typeof reconcileRoster>>;
  port(
    goal: Goal,
    removal?: { through: string; revision: string | null },
  ): PeoplePort;
  permission?(
    projectId: string,
    email: string,
    subject: string,
    revision: string,
    canStartProjects: boolean,
  ): Promise<void>;
  journal: PeopleStore;
}
export type PeoplePanelState = {
  deployment: string;
  projects: Project[];
  projectId: string | null;
  checkedAt: string | null;
  roster: ReturnType<typeof reconcileRoster> | null;
  records: Awaited<ReturnType<PeopleStore["records"]>>;
  message: string;
};
export class PeoplePanel {
  private view: PeoplePanelState = {
    deployment: "",
    projects: [],
    projectId: null,
    checkedAt: null,
    roster: null,
    records: [],
    message: "Refresh to check the configured deployment.",
  };
  constructor(private readonly backend: () => Promise<PeopleBackend>) {}
  state() {
    return structuredClone(this.view);
  }
  private async refresh(
    b: PeopleBackend,
    projectId: string | null,
    message: string,
  ) {
    const projects = await b.projects();
    if (projectId && !projects.some((p) => p.id === projectId))
      return refusal("protected");
    const roster = projectId ? await b.list(projectId) : null;
    const records = (await b.journal.records()).filter(
      (r) =>
        r.target.deployment === b.deployment &&
        (r.status === "pending" ||
          r.status === "undoing" ||
          (r.goal === "invite" && r.status === "complete")) &&
        // A removal is about the account, so any project can finish it.
        (!projectId || r.goal === "remove" || r.target.projectId === projectId),
    );
    this.view = {
      deployment: b.deployment,
      projects,
      projectId,
      checkedAt: new Date().toISOString(),
      roster,
      records,
      message,
    };
  }
  async act(input: unknown): Promise<boolean> {
    try {
      const command = z
        .discriminatedUnion("action", [
          z.strictObject({
            action: z.literal("refresh"),
            projectId: uuid.nullable(),
          }),
          z.strictObject({
            action: z.literal("invite"),
            canStartProjects: z.literal(true).optional(),
            deployment: z.string(),
            projectId: uuid,
            email: MemberEmailSchema,
            role: z.enum(["editor", "researcher", "viewer"]),
            confirmed: z.literal(true),
          }),
          z.strictObject({
            action: z.literal("remove"),
            deployment: z.string(),
            projectId: uuid,
            email: MemberEmailSchema,
            role: z.enum(["editor", "researcher", "viewer"]),
            removalRevision: z.string().optional(),
            confirmed: z.literal(true),
          }),
          z.strictObject({
            action: z.literal("permission"),
            deployment: z.string(),
            projectId: uuid,
            email: MemberEmailSchema,
            subject: z.string(),
            revision: z.string(),
            canStartProjects: z.boolean(),
            confirmed: z.literal(true),
          }),
          z.strictObject({
            action: z.enum(["retry", "undo"]),
            deployment: z.string(),
            projectId: uuid,
            email: MemberEmailSchema,
            role: z.enum(["editor", "researcher", "viewer"]),
            operationId: uuid,
            removalRevision: z.string().optional(),
            confirmed: z.literal(true),
          }),
        ])
        .parse(input);
      const b = await this.backend();
      if (command.action === "refresh") {
        await this.refresh(
          b,
          command.projectId,
          "Roster checked. Unknown is not absent.",
        );
        return true;
      }
      if (
        command.deployment !== b.deployment ||
        command.deployment !== this.view.deployment ||
        command.projectId !== this.view.projectId ||
        !this.view.checkedAt
      )
        return refusal("conflict");
      if (command.action === "permission") {
        const row = this.view.roster?.rows.find(
          (r) =>
            r.email === command.email &&
            r.subject === command.subject &&
            r.permissionRevision === command.revision &&
            !r.conflict,
        );
        if (
          !row ||
          !b.permission ||
          !this.view.roster ||
          !Object.values(this.view.roster.complete).every(Boolean)
        )
          return refusal("conflict");
        await b.permission(
          command.projectId,
          command.email,
          command.subject,
          command.revision,
          command.canStartProjects,
        );
        await this.refresh(
          b,
          command.projectId,
          "Project creation permission updated.",
        );
        return true;
      }
      const { projectId, email, role } = command;
      let targetProject = projectId;
      let invitePermission: true | undefined;
      let goal: Goal;
      let operationId: string;
      const mode = command.action === "undo" ? "undo" : "run";
      if ("operationId" in command) {
        const record = await b.journal.load(command.operationId);
        if (
          !record ||
          record.target.email !== email ||
          record.target.role !== role ||
          (record.goal !== "remove" && record.target.projectId !== projectId) ||
          record.target.deployment !== b.deployment ||
          (mode === "undo" && record.goal !== "invite") ||
          (command.action === "retry" &&
            !["pending", "undoing"].includes(record.status))
        )
          return refusal("conflict");
        if (record.status === "undoing" && command.action === "retry")
          return refusal("conflict");
        goal = record.goal;
        targetProject = record.target.projectId;
        invitePermission = record.target.canStartProjects;
        operationId = record.target.operationId;
      } else {
        goal = command.action;
        invitePermission =
          command.action === "invite" ? command.canStartProjects : undefined;
        operationId = randomUUID();
      }
      const revision =
        "removalRevision" in command ? command.removalRevision : undefined;
      // The list the Administrator confirmed has to be the one on screen.
      if (
        revision !==
        (goal === "remove"
          ? this.view.roster?.rows.find((r) => r.email === email)?.removal
              ?.revision
          : undefined)
      )
        return refusal("conflict");
      const result = await runPeopleSteps(
        goal === "remove"
          ? b.port(goal, { through: projectId, revision: revision ?? null })
          : b.port(goal),
        b.journal,
        parsePeopleTarget({
          deployment: b.deployment,
          projectId: targetProject,
          email,
          role,
          operationId,
          ...(invitePermission ? { canStartProjects: true } : {}),
        }),
        goal,
        mode,
      );
      const message = result.ok
        ? mode === "undo"
          ? "Invite changes undone."
          : goal === "invite"
            ? "Invite layers confirmed."
            : "Removed from VERA; you own the projects they owned, and their Access entry is gone. Existing edge tokens may persist until expiry; VERA denies the removed subject."
        : `Stopped: ${result.reason}${result.layer ? " (" + result.layer + ")" : ""}. Check the roster and recorded operation before retrying.`;
      try {
        await this.refresh(b, projectId, message);
      } catch {
        this.view = {
          ...this.view,
          checkedAt: null,
          roster: null,
          message:
            "Operation ended; refresh unavailable. Check recorded intent before retrying.",
        };
      }
      return result.ok;
    } catch (e) {
      this.view = {
        ...this.view,
        checkedAt: null,
        roster: null,
        message:
          e instanceof PeoplePortRefusal && e.reason === "protected"
            ? "Protected or unsupported deployment. No further changes attempted."
            : "People unavailable or state changed. Refresh and check private configuration.",
      };
      return false;
    }
  }
}
export function livePeopleBackend(
  env: Record<string, string>,
  journal: PeopleStore,
): Promise<PeopleBackend> {
  return (async () => {
    const binding = peopleBinding(env);
    const transport = await localPeopleTransport(env, binding);
    const port = (
      goal: Goal,
      removal?: ConstructorParameters<typeof ProviderPeoplePort>[4],
    ) => new ProviderPeoplePort(binding, transport, journal, goal, removal);
    return {
      deployment: binding.deployment,
      projects: () => port("invite").projects(),
      list: (projectId) => port("invite").list(projectId),
      permission: (...args) => port("invite").permission(...args),
      port,
      journal,
    };
  })();
}
const demoProject = "00000000-0000-4000-8000-000000000001";
export function demoPeoplePanel(): PeoplePanel {
  const journal = new MemoryPeopleJournal();
  const people = new Map<string, Record<Layer, KnownLayer>>();
  const permissions = new Map<string, boolean>();
  let revision = 0;
  let failed = false;
  const identity = (email: string) => hash(email);
  const row = (email: string): Record<Layer, KnownLayer> => {
    if (!people.has(email))
      people.set(email, {
        access: known("absent", "none-access", null, null, null),
        account: known("absent", "none-account", null, null, null),
        membership: known("absent", "none-membership", null, null, null),
      });
    return people.get(email)!;
  };
  const deployment = "example-only";
  const observe = async (
    target: SubjectTarget,
  ): Promise<PeopleObservation> => ({
    deployment,
    projectId: demoProject,
    email: target.email,
    authority:
      target.email === "producer@example.test"
        ? "protected"
        : target.email === "unknown@example.test"
          ? "unknown"
          : "eligible",
    otherMemberships: 0,
    layers: structuredClone(row(target.email)),
  });
  const port = (): PeoplePort => ({
    observe,
    async apply(layer, target, desired, expected) {
      if (hash(await observe(target)) !== hash(expected))
        return refusal("conflict");
      if (
        target.email === "partial@example.test" &&
        layer === "account" &&
        desired === "present" &&
        !failed
      ) {
        failed = true;
        return refusal();
      }
      const old = row(target.email)[layer];
      const value = known(
        desired,
        String(++revision),
        layer === "access"
          ? desired === "present"
            ? target.email
            : null
          : (old.identity ?? identity(target.email) + layer),
        layer === "access"
          ? null
          : (old.subject ?? "demo:" + identity(target.email)),
        layer === "membership" && desired === "present" ? target.role : null,
      );
      if (layer === "membership") {
        if (desired === "absent") permissions.set(target.email, false);
        else if (target.canStartProjects) permissions.set(target.email, true);
      }
      row(target.email)[layer] = value;
      return structuredClone(value);
    },
  });
  const producer = row("producer@example.test");
  producer.access = known(
    "present",
    "producer-access",
    "producer@example.test",
    null,
    null,
  );
  producer.account = known(
    "present",
    "producer-account",
    "producer",
    "demo:producer",
    null,
  );
  producer.membership = known(
    "present",
    "producer-membership",
    "owner",
    "demo:producer",
    "owner",
  );
  const b: PeopleBackend = {
    deployment,
    journal,
    port,
    async permission(projectId, email, subject, expectedRevision, desired) {
      await journal.exclusive(async () => {
        if (email === "producer@example.test") return refusal("protected");
        const layers = people.get(email);
        if (
          projectId !== demoProject ||
          !layers ||
          layers.account.state !== "present" ||
          layers.account.subject !== subject ||
          layers.membership.revision !== expectedRevision ||
          (await journal.records()).some(
            (r) =>
              r.target.email === email &&
              (r.status === "pending" || r.status === "undoing"),
          )
        )
          return refusal("conflict");
        permissions.set(email, desired);
        layers.membership = {
          ...layers.membership,
          revision: String(++revision),
        };
      });
    },
    async projects() {
      return [{ id: demoProject, name: "Example project" }];
    },
    async list() {
      const access: AccessRow[] = [],
        accounts: AccountRow[] = [],
        members: MembershipRow[] = [];
      for (const [email, layers] of people) {
        if (layers.access.state === "present")
          access.push({ email, identity: layers.access.identity! });
        if (layers.account.identity)
          accounts.push({
            email,
            identity: layers.account.identity,
            subject: layers.account.subject!,
            enabled: layers.account.state === "present",
          });
        if (layers.membership.state === "present")
          members.push({
            subject: layers.membership.subject!,
            identity: layers.membership.identity!,
            role: layers.membership.role!,
            version: 1,
          });
      }
      const roster = reconcileRoster(
        { complete: true, rows: access },
        { complete: true, rows: accounts },
        { complete: true, rows: members },
      );
      return {
        ...roster,
        rows: roster.rows.map((r) => {
          if (!r.email || r.accountStatus !== "enabled") return r;
          if (r.email === "producer@example.test")
            return { ...r, canStartProjects: true };
          return {
            ...r,
            canStartProjects: permissions.get(r.email) ?? false,
            permissionRevision: people.get(r.email)?.membership.revision,
            removal: {
              revision: people.get(r.email)!.membership.revision,
              takeOver: [],
              leave: r.membershipRole
                ? [{ name: "Example project", private: false }]
                : [],
            },
          };
        }),
      };
    },
  };
  return new PeoplePanel(async () => b);
}

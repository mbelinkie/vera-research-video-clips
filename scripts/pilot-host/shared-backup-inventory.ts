// TL#1256: closed-database inventory; no runtime credentials or secrets.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import {
  fencedRoles,
  sharedMaintenanceRefusal as refuse,
} from "./shared-maintenance.ts";

export const sharedPrincipalNames = [
  "vera_catalog_owner",
  "vera_catalog_runtime",
  "vera_authoring_owner",
  "vera_authoring_runtime",
  "vera_catalog_lock_owner",
  "vera_authority_state_owner",
  "vera_authority_journal_broker",
  "vera_authority_maintenance",
  "vera_authority_candidate",
].sort();
const schemas = ["public", "stt_authoring"];
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
// A dump and restore keep the meaning of a privilege list and an expression but
// not their spelling: an owner's implied rights become explicit, and nested
// brackets are flattened. Compare the meaning, with implied rights written out.
const acl = (column: string, kind: string, owner: string) =>
  `(SELECT array_agg(a::text ORDER BY a::text) FROM unnest(coalesce(${column},acldefault(${kind},${owner}))) a)::text`;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const hex = /^[a-f0-9]{64}$/u;

export type RetainedPicture = {
  project: string;
  revision: string;
  sha256: string;
  byteCount: number;
};
/** Walk current and archived documents, checkpoints, operation payloads and
 * build snapshots. A kept pin is identified by revision, not the current
 * Research source/quote image. Text JSON columns are handled by the caller. */
export function retainedPictures(value: unknown): RetainedPicture[] {
  const found = new Map<string, RetainedPicture>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const row = node as Record<string, unknown>;
    if (
      "researchProjectId" in row &&
      "revisionId" in row &&
      "original" in row
    ) {
      const original = row.original as Record<string, unknown> | null;
      if (
        typeof row.researchProjectId !== "string" ||
        !uuid.test(row.researchProjectId) ||
        typeof row.revisionId !== "string" ||
        !uuid.test(row.revisionId) ||
        !original ||
        typeof original.sha256 !== "string" ||
        !hex.test(original.sha256) ||
        typeof original.byteCount !== "number" ||
        !Number.isSafeInteger(original.byteCount) ||
        original.byteCount < 1 ||
        original.byteCount > 20 * 1024 * 1024
      )
        throw refuse();
      const pin = {
        project: row.researchProjectId,
        revision: row.revisionId,
        sha256: original.sha256,
        byteCount: original.byteCount,
      };
      const key = [pin.project, pin.revision, pin.sha256].join("/");
      if (found.has(key) && found.get(key)!.byteCount !== pin.byteCount)
        throw refuse();
      found.set(key, pin);
    }
    if ("researchQuotePicture" in row) {
      const pin = row.researchQuotePicture;
      if (
        !pin ||
        typeof pin !== "object" ||
        !("researchProjectId" in pin) ||
        !("revisionId" in pin) ||
        !("original" in pin)
      )
        throw refuse();
    }
    for (const child of Object.values(row)) visit(child);
  };
  visit(value);
  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pin]) => pin);
}

/** Match project-service-host's research-quote-picture-cache.ts. */
export const authoringPicturesRoot = (home: string) =>
  join(home, ".local", "state", "vera", "research-quote-pictures");

export async function checkPictureFolder(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw refuse();
}

export async function readRetainedPicture(
  root: string,
  pin: RetainedPicture,
): Promise<Buffer> {
  if (
    !uuid.test(pin.project) ||
    !uuid.test(pin.revision) ||
    !hex.test(pin.sha256) ||
    !Number.isSafeInteger(pin.byteCount) ||
    pin.byteCount < 1 ||
    pin.byteCount > 20 * 1024 * 1024
  )
    throw refuse();
  for (const path of [
    root,
    join(root, pin.project),
    join(root, pin.project, pin.revision),
  ])
    await checkPictureFolder(path);
  const handle = await open(
    join(root, pin.project, pin.revision, pin.sha256),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.size !== pin.byteCount ||
      (info.mode & 0o077) !== 0
    )
      throw refuse();
    const bytes = await handle.readFile();
    if (
      bytes.length !== pin.byteCount ||
      createHash("sha256").update(bytes).digest("hex") !== pin.sha256
    )
      throw refuse();
    return bytes;
  } finally {
    await handle.close();
  }
}

const pictureKey = (pin: RetainedPicture) =>
  [pin.project, pin.revision, pin.sha256].join("/");

/** #1239: retained pictures that no saved row names. An edit that was accepted
 * a moment ago names its picture only inside the live text, and Authoring
 * keeps the picture before the edit can exist. Anything else in the folder, such
 * as half a file, is not a picture. */
export async function unlistedPictures(
  root: string,
  listed: readonly RetainedPicture[],
): Promise<RetainedPicture[]> {
  const known = new Set(listed.map(pictureKey));
  const found: RetainedPicture[] = [];
  for (const project of (await readdir(root)).filter((n) => uuid.test(n)))
    for (const revision of (await readdir(join(root, project))).filter((n) =>
      uuid.test(n),
    ))
      for (const sha256 of (
        await readdir(join(root, project, revision))
      ).filter((n) => hex.test(n))) {
        const { size } = await lstat(join(root, project, revision, sha256));
        const pin = { project, revision, sha256, byteCount: size };
        if (known.has(pictureKey(pin))) continue;
        const usable = await readRetainedPicture(root, pin).then(
          () => true,
          () => false,
        );
        if (usable) found.push(pin);
      }
  return found.sort((a, b) => pictureKey(a).localeCompare(pictureKey(b)));
}

/** #1239: what an opening adds, and closing takes away again, is one CONNECT for
 * each runtime login. Exactly that is required, and left out. */
function closedDatabaseAcl(text: unknown): string {
  const entries = String(text).slice(1, -1).split(",");
  const added = entries.filter((entry) =>
    fencedRoles.some((name) => entry.startsWith(name + "=")),
  );
  if (
    added.length !== fencedRoles.length ||
    !added.every((entry) => /^[a-z_]+=c\/[^/]+$/u.test(entry))
  )
    throw refuse();
  return `{${entries.filter((entry) => !added.includes(entry)).join(",")}}`;
}

/** Capture cluster-global role state and this database's ACL/settings without
 * querying application schemas. No credentials or password hashes. With `open`
 * both services are running: their logins must be enabled, and are recorded as
 * the closed state that a restore compares with. */
export async function readSharedGlobalInventory(
  db: DatabaseFenceConnection,
  open = false,
) {
  const running = (name: unknown) =>
    open && (fencedRoles as readonly unknown[]).includes(name);
  const query = async (sql: string, values?: unknown[]) =>
    (await db.query(sql, values)).rows;
  const roles = await query(
    `SELECT rolname AS name,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil::text,rolconfig
    FROM pg_roles WHERE rolname=ANY($1::text[]) ORDER BY rolname`,
    [sharedPrincipalNames],
  );
  if (
    JSON.stringify(roles.map((r) => r.name)) !==
    JSON.stringify(sharedPrincipalNames)
  )
    throw refuse();
  const memberships = await query(
    `SELECT pg_get_userbyid(roleid) AS role, pg_get_userbyid(member) AS member, pg_get_userbyid(grantor) AS grantor, admin_option, inherit_option, set_option
    FROM pg_auth_members WHERE pg_get_userbyid(roleid)=ANY($1::text[]) OR pg_get_userbyid(member)=ANY($1::text[]) ORDER BY 1,2,3`,
    [sharedPrincipalNames],
  );
  const owners = [
    "vera_catalog_owner",
    "vera_authoring_owner",
    "vera_catalog_lock_owner",
    "vera_authority_state_owner",
  ].sort();
  if (
    roles.some(
      (r) =>
        r.rolsuper !== false ||
        r.rolinherit !== false ||
        r.rolcreaterole !== false ||
        r.rolcreatedb !== false ||
        r.rolreplication !== false ||
        r.rolbypassrls !== false ||
        r.rolcanlogin !==
          (r.name === "vera_authority_maintenance" || running(r.name)),
    ) ||
    memberships.length !== owners.length ||
    memberships.some(
      (m, i) =>
        m.role !== owners[i] ||
        m.member !== "vera_authority_maintenance" ||
        m.admin_option !== false ||
        m.inherit_option !== false ||
        m.set_option !== true,
    )
  )
    throw refuse();
  const database = await query(
    `SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text AS acl FROM pg_database WHERE datname=current_database()`,
  );
  const databaseSettings = await query(
    `SELECT d.datname AS database, CASE WHEN s.setrole=0 THEN '' ELSE pg_get_userbyid(s.setrole) END AS role, s.setconfig
    FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase
    WHERE d.datname=current_database() ORDER BY 1,2`,
  );
  if (
    database.length !== 1 ||
    sharedPrincipalNames.includes(String(database[0]?.owner))
  )
    throw refuse();
  if (open) {
    for (const role of roles) if (running(role.name)) role.rolcanlogin = false;
    database[0]!.acl = closedDatabaseAcl(database[0]!.acl);
  }
  return { roles, memberships, database, databaseSettings };
}

/** The same release restored into another database differs only in that
 * database's own name. These digests identify the release's privileges and
 * schema wherever it lives; every other difference still changes them. */
export function sharedReleaseDigests(inventory: {
  roleAcl: { database: unknown[]; databaseSettings: unknown[] };
  schema: unknown;
}) {
  const nameless = (rows: unknown[], key: string) =>
    rows.map((row) => ({ ...(row as Record<string, unknown>), [key]: "" }));
  return {
    roleAclDigest: digest({
      ...inventory.roleAcl,
      database: nameless(inventory.roleAcl.database, "datname"),
      databaseSettings: nameless(
        inventory.roleAcl.databaseSettings,
        "database",
      ),
    }),
    schemaDigest: digest(inventory.schema),
  };
}

/** Capture exact schema, role/ACL, row and sequence inventories on the same
 * transaction as pg_export_snapshot. Never read pg_authid/password hashes. */
export async function readSharedBackupInventory(
  db: DatabaseFenceConnection,
  open = false,
) {
  const query = async (sql: string, values?: unknown[]) =>
    (await db.query(sql, values)).rows;
  const namespaces = await query(
    `SELECT nspname AS name, pg_get_userbyid(nspowner) AS owner, ${acl("nspacl", "'n'", "nspowner")} AS acl FROM pg_namespace WHERE left(nspname,3)<>'pg_' AND nspname <> 'information_schema' ORDER BY nspname`,
  );
  if (JSON.stringify(namespaces.map((n) => n.name)) !== JSON.stringify(schemas))
    throw refuse();
  if (
    (
      await query(
        `SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
     WHERE n.nspname=ANY($1::text[]) AND a.grantee=0 AND a.privilege_type IN ('USAGE','CREATE') LIMIT 1`,
        [schemas],
      )
    ).length
  )
    throw refuse();
  const global = await readSharedGlobalInventory(db, open);
  const effective = await query(
    `SELECT r.rolname,n.nspname,has_database_privilege(r.oid,current_database(),'CONNECT') AS connect,
    has_schema_privilege(r.oid,n.oid,'USAGE') AS usage,has_schema_privilege(r.oid,n.oid,'CREATE') AS "create"
    FROM pg_roles r CROSS JOIN pg_namespace n WHERE r.rolname=ANY($1::text[]) AND n.nspname=ANY($2::text[]) ORDER BY 1,2`,
    [sharedPrincipalNames, schemas],
  );
  if (
    effective.length !== sharedPrincipalNames.length * schemas.length ||
    effective.some(
      (r) =>
        r.connect !==
        (r.rolname === "vera_authority_maintenance" ||
          (open && (fencedRoles as readonly unknown[]).includes(r.rolname))),
    )
  )
    throw refuse();
  if (open)
    for (const r of effective)
      r.connect = r.rolname === "vera_authority_maintenance";
  const relations = await query(
    `SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,pg_get_userbyid(c.relowner) AS owner,CASE WHEN c.relkind IN ('i','I') THEN NULL ELSE ${acl("c.relacl", "CASE WHEN c.relkind='S' THEN 's' ELSE 'r' END::\"char\"", "c.relowner")} END AS acl,
    c.relrowsecurity,c.relforcerowsecurity,c.reloptions
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1::text[]) ORDER BY 1,2`,
    [schemas],
  );
  // These objects are outside the supported two-schema dump inventory.
  if (
    relations.some((r) => r.kind === "f") ||
    (await query("SELECT oid FROM pg_largeobject_metadata LIMIT 1")).length
  )
    throw refuse();
  const columns = await query(
    `SELECT n.nspname AS schema,c.relname AS relation,a.attname AS name,a.attnum,format_type(a.atttypid,a.atttypmod) AS type,
    a.attnotnull,a.attidentity,a.attgenerated,a.attacl::text AS acl,pg_get_expr(d.adbin,d.adrelid,true) AS "default"
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2,a.attnum`,
    [schemas],
  );
  const functions = await query(
    `SELECT n.nspname AS schema,p.proname AS name,pg_get_function_identity_arguments(p.oid) AS args,
    pg_get_userbyid(p.proowner) AS owner,${acl("p.proacl", "'f'", "p.proowner")} AS acl,p.prosecdef,p.proconfig,pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY($1::text[]) AND p.prokind<>'a' ORDER BY 1,2,3`,
    [schemas],
  );
  const triggers = await query(
    `SELECT n.nspname AS schema,c.relname AS relation,t.tgname AS name,t.tgenabled,pg_get_triggerdef(t.oid,true) AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=ANY($1::text[]) AND NOT t.tgisinternal ORDER BY 1,2,3`,
    [schemas],
  );
  const defaults = await query(
    `SELECT pg_get_userbyid(d.defaclrole) AS owner,coalesce(n.nspname,'') AS schema,d.defaclobjtype,d.defaclacl::text AS acl
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace
    WHERE n.nspname=ANY($1::text[]) OR d.defaclnamespace=0 ORDER BY 1,2,3`,
    [schemas],
  );
  const constraints = await query(
    `SELECT n.nspname AS schema,c.relname AS relation,t.conname AS name,pg_get_constraintdef(t.oid,true) AS definition,t.convalidated
    FROM pg_constraint t JOIN pg_class c ON c.oid=t.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=ANY($1::text[]) ORDER BY 1,2,3`,
    [schemas],
  );
  const indexes = await query(
    `SELECT schemaname AS schema,tablename AS relation,indexname AS name,pg_get_indexdef(format('%I.%I',schemaname,indexname)::regclass,0,true) AS definition
    FROM pg_indexes WHERE schemaname=ANY($1::text[]) ORDER BY 1,2,3`,
    [schemas],
  );
  const views = await query(
    `SELECT n.nspname AS schema,c.relname AS name,pg_get_viewdef(c.oid,true) AS definition
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY($1::text[]) AND c.relkind IN ('v','m') ORDER BY 1,2`,
    [schemas],
  );
  const types = await query(
    `SELECT n.nspname AS schema,t.typname AS name,t.typtype,t.typcategory,pg_get_userbyid(t.typowner) AS owner,${acl("t.typacl", "'T'", "t.typowner")} AS acl,
    t.typnotnull,t.typdefault,format_type(t.typbasetype,t.typtypmod) AS base
    FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY($1::text[]) ORDER BY 1,2`,
    [schemas],
  );
  const enums = await query(
    `SELECT n.nspname AS schema,t.typname AS name,e.enumsortorder,e.enumlabel
    FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname=ANY($1::text[]) ORDER BY 1,2,3`,
    [schemas],
  );
  const policies = await query(
    `SELECT schemaname AS schema,tablename AS relation,policyname AS name,permissive,roles,cmd,qual,with_check
    FROM pg_policies WHERE schemaname=ANY($1::text[]) ORDER BY 1,2,3`,
    [schemas],
  );
  const sequences = await query(
    `SELECT schemaname AS schema,sequencename AS name,data_type::text,start_value::text,min_value::text,max_value::text,increment_by::text,cycle,cache_size::text FROM pg_sequences WHERE schemaname=ANY($1::text[]) ORDER BY 1,2`,
    [schemas],
  );
  const sequenceStates = [];
  for (const s of sequences)
    sequenceStates.push({
      ...s,
      state: await query(
        "SELECT last_value::text,is_called FROM " +
          quote(String(s.schema)) +
          "." +
          quote(String(s.name)),
      ),
    });
  const tables = [];
  const pins: RetainedPicture[] = [];
  for (const rel of relations.filter((r) => r.kind === "r" || r.kind === "m")) {
    const rows = await query(
      "SELECT to_jsonb(t)::text AS data FROM ONLY " +
        quote(String(rel.schema)) +
        "." +
        quote(String(rel.name)) +
        " t",
    );
    const canonical = rows.map((r) => String(r.data)).sort();
    tables.push({
      schema: rel.schema,
      name: rel.name,
      count: rows.length,
      digest: digest(canonical),
    });
    if (rel.schema === "stt_authoring")
      for (const raw of canonical) {
        const row = JSON.parse(raw) as Record<string, unknown>;
        for (const [key, value] of Object.entries(row)) {
          if (typeof value === "string" && key.endsWith("_json"))
            row[key] = JSON.parse(value);
        }
        pins.push(...retainedPictures(row));
      }
  }
  // The duplicate checks include references from different historical rows.
  const pictures = retainedPictures(
    pins.map((p) => ({
      researchProjectId: p.project,
      revisionId: p.revision,
      original: { sha256: p.sha256, byteCount: p.byteCount },
    })),
  );
  return {
    roleAcl: {
      ...global,
      effective,
      namespaces,
      relations,
      columns,
      functions,
      defaults,
      types,
      policies,
    },
    schema: {
      namespaces,
      relations,
      columns,
      functions,
      triggers,
      defaults,
      constraints,
      indexes,
      views,
      types,
      enums,
      policies,
      sequences,
    },
    data: { tables, sequenceStates },
    pictures,
  };
}

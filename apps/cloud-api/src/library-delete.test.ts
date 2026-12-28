import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptHttpFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { ANSWER_HEADER, FRONT_DOOR_HEADER } from "./front-door/handover.ts";

// #1058: Delete… for clips, stills and audio. Research asks Authoring, over the
// signed front door, whether any script uses the item. Only "no" deletes it.
const secret = "synthetic-front-door-secret-0123456789-abcdef";
type Saved = { id: string; version: number };

let database: PGlite;
let authoring: Server;
let connected: ReturnType<typeof createCloudApi>;
let alone: ReturnType<typeof createCloudApi>;
let project: string;
let source: Saved;
let owner: Awaited<ReturnType<typeof person>>;
let viewer: Awaited<ReturnType<typeof person>>;
/** What the synthetic Authoring says next, and what it was asked. */
let answer: { status?: number; body?: unknown; forged?: boolean; hang?: true };
let asked: { path: string; claims: Record<string, unknown> }[] = [];

async function person(label: string) {
  const id = randomUUID();
  const via =
    (app: ReturnType<typeof createCloudApi>) =>
    (
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${id}|fixture:${label}` },
        ...(payload ? { payload } : {}),
      });
  const request = via(connected);
  await request("POST", "/api/session/register", { displayName: label });
  return { request, withoutAuthoring: via(alone) };
}

beforeAll(async () => {
  authoring = createServer((request, response) => {
    const statement = String(request.headers[FRONT_DOOR_HEADER]);
    asked.push({
      path: request.url!,
      claims: JSON.parse(
        Buffer.from(statement.split(".")[1]!, "base64url").toString(),
      ) as Record<string, unknown>,
    });
    if (answer.hang) return;
    response.writeHead(answer.status ?? 200, {
      "content-type": "application/json",
      [ANSWER_HEADER]: createHmac(
        "sha256",
        answer.forged ? "another program" : secret,
      )
        .update("vera-front-door-answer/v1\n")
        .update(statement)
        .digest("base64url"),
    });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) =>
    authoring.listen(0, "127.0.0.1", resolve),
  );
  database = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const base = {
    catalog,
    authenticate: authenticateDevBearer,
  };
  alone = createCloudApi(base);
  connected = createCloudApi({
    ...base,
    authoring: {
      port: (authoring.address() as AddressInfo).port,
      secret,
      throughTunnel: false,
      // Only the browser's own way in reads sessions.
      sessions: {} as never,
    },
  });
  owner = await person("owner");
  viewer = await person("viewer");
  project = (
    await owner.request("POST", "/api/projects", { name: "Delete" })
  ).json<Saved>().id;
  await inviteAndAcceptHttpFixtureMember(
    owner.request,
    viewer.request,
    `/api/projects/${project}`,
    "viewer",
  );
  source = (
    await owner.request("POST", `/api/projects/${project}/sources`, {
      kind: "offline",
      details: { subtype: "book" },
    })
  ).json<Saved>();
}, 60_000);
beforeEach(() => {
  answer = { body: { used: false } };
  asked = [];
});
afterAll(async () => {
  await connected?.close();
  await alone?.close();
  await database?.close();
  authoring?.closeAllConnections();
  authoring?.close();
});

const content = {
  clip: { startMs: 0, endMs: 1_000, text: "Synthetic words" },
  still: {},
  audio: { startMs: 0, endMs: 1_000 },
  quote: { text: "Synthetic quote" },
};
async function add(kind: keyof typeof content) {
  const saved = await owner.request("POST", `/api/projects/${project}/items`, {
    kind,
    sourceId: source.id,
    content: content[kind],
    topics: ["Synthetic topic"],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  return saved.json<Saved>();
}
/** A clip logged from the player, kept in the older clip table. */
async function addLoggedClip() {
  const saved = await owner.request("POST", `/api/projects/${project}/clips`, {
    idempotencyKey: randomUUID(),
    video: {
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "Synthetic video",
    },
    selection: {
      selectionType: "player_time_range",
      sourceStartMs: 0,
      sourceEndMs: 1_000,
      exportStartMs: 0,
      exportEndMs: 1_000,
      origin: "manual_player",
      speechStatus: "transcript_unavailable",
    },
    notes: "Synthetic clip",
    tags: ["Synthetic topic"],
  });
  expect(saved.statusCode, saved.body).toBe(201);
  return saved.json<Saved & { catalogVideoId: string }>();
}
const at = (item: Saved) => `/api/projects/${project}/items/${item.id}`;
const remove = (item: Saved, who = owner.request) =>
  who("DELETE", at(item), { expectedVersion: item.version });
const exists = async (item: Saved) =>
  (await owner.request("GET", at(item))).statusCode === 200;
const code = (response: { json: () => unknown }) =>
  (response.json() as { error: { code: string } }).error.code;

describe("deleting a Library item (#1058)", () => {
  it.each(["clip", "still", "audio", "quote"] as const)(
    "deletes one unused %s for good and keeps its source and the others",
    async (kind) => {
      const item = await add(kind);
      const other = await add(kind);
      await owner.request("PUT", `${at(item)}/hidden`, { hidden: true });
      const deleted = await remove(item);
      expect(deleted.statusCode, deleted.body).toBe(204);
      expect(await exists(item)).toBe(false);
      expect(await exists(other)).toBe(true);
      const read = await owner.request(
        "GET",
        `/api/projects/${project}/sources/${source.id}`,
      );
      expect(read.statusCode).toBe(200);
      expect(
        (
          await database.query(
            "SELECT 1 FROM library_item_hides WHERE item_id=$1",
            [item.id],
          )
        ).rows,
      ).toEqual([]);
      // Research asks as itself, about exactly this item, and names nobody.
      expect(asked).toHaveLength(1);
      const path = `/front-door/library-item-use?item=${item.id}`;
      expect(asked[0]!.path).toBe(path);
      expect(asked[0]!.claims).toMatchObject({
        kind: "control",
        method: "POST",
        path,
      });
      expect(asked[0]!.claims).not.toHaveProperty("personId");
    },
  );

  it("deletes a clip logged from the player, and says so to Authoring's clip list", async () => {
    const clip = await addLoggedClip();
    const other = await addLoggedClip();
    expect((await remove(clip)).statusCode).toBe(204);
    expect(await exists(clip)).toBe(false);
    expect(await exists(other)).toBe(true);
    const events = await database.query(
      "SELECT 1 FROM sync_events WHERE entity_id=$1 AND event_type='clip_candidate.deleted'",
      [clip.id],
    );
    expect(events.rows).toHaveLength(1);
    const video = await owner.request(
      "GET",
      `/api/projects/${project}/sources/${clip.catalogVideoId}`,
    );
    expect(video.statusCode).toBe(200);
  });

  it("refuses a Viewer before asking anything", async () => {
    for (const item of [
      await add("clip"),
      await add("still"),
      await add("audio"),
      await addLoggedClip(),
    ]) {
      expect((await remove(item, viewer.request)).statusCode).toBe(403);
      expect(await exists(item)).toBe(true);
    }
    expect(asked).toEqual([]);
  });

  it.each(["clip", "still", "audio", "quote"] as const)(
    "keeps a %s that a script uses",
    async (kind) => {
      const item = await add(kind);
      answer = { body: { used: true } };
      const refused = await remove(item);
      expect(refused.statusCode).toBe(409);
      expect(code(refused)).toBe("library_item_in_use");
      expect(await exists(item)).toBe(true);
    },
  );

  it("never takes a missing or wrong answer for 'unused'", async () => {
    const item = await add("still");
    for (const wrong of [
      { status: 503, body: { error: "service_unavailable" } },
      { status: 404, body: { error: "not_found" } },
      { forged: true, body: { used: false } },
      { body: {} },
      { body: { used: "no" } },
      { body: null },
      { body: { used: false, padding: "x".repeat(5_000) } },
      { hang: true as const },
    ]) {
      answer = wrong;
      const refused = await remove(item);
      expect(refused.statusCode, JSON.stringify(wrong).slice(0, 80)).toBe(503);
      expect(code(refused)).toBe("library_item_use_unknown");
      expect(await exists(item)).toBe(true);
    }
  }, 15_000);

  it("refuses without Authoring, except a quote, which deletes as before", async () => {
    for (const kind of ["clip", "still", "audio"] as const) {
      const item = await add(kind);
      const refused = await remove(item, owner.withoutAuthoring);
      expect(refused.statusCode).toBe(503);
      expect(code(refused)).toBe("library_item_use_unknown");
      expect(await exists(item)).toBe(true);
    }
    const quote = await add("quote");
    expect((await remove(quote, owner.withoutAuthoring)).statusCode).toBe(204);
  });

  it("deletes only the version the person saw", async () => {
    for (const item of [await add("clip"), await addLoggedClip()]) {
      await owner.request("PATCH", at(item), {
        expectedVersion: item.version,
        notes: "Changed since",
      });
      const refused = await remove(item);
      expect(refused.statusCode).toBe(409);
      expect(code(refused)).toBe("conflict");
      expect(await exists(item)).toBe(true);
    }
    expect(asked).toEqual([]);
  });

  it("keeps a clip that has been exported", async () => {
    const clip = await addLoggedClip();
    // Export itself needs transcript evidence; its record is what matters here.
    const job = randomUUID();
    await database.query(
      `INSERT INTO jobs(id,project_id,kind,state,idempotency_key,payload)
       VALUES($1,$2,'export','queued',$3,'{}')`,
      [job, project, job],
    );
    await database.query(
      `INSERT INTO export_requests(id,job_id,clip_id,project_id,mode,video_snapshot,selection_snapshot,
         source_language_class,preset_snapshot,resolved_settings_snapshot,requested_by)
       SELECT $1,$2,id,project_id,'logged','{}','{}','unknown','{}','{}',created_by
       FROM clip_candidates WHERE id=$3`,
      [randomUUID(), job, clip.id],
    );
    const refused = await remove(clip);
    expect(refused.statusCode).toBe(409);
    expect(code(refused)).toBe("library_item_exported");
    expect(await exists(clip)).toBe(true);
  });
});

/**
 * Fixed sample data for the design-fidelity app host (RS-DF-01, #249). It
 * follows the r14 design's own fixture project, "Urban Heat Research", so the
 * app and the design show the same records. Everything here is synthetic.
 * Later RS-DF tickets extend it state by state; change it only with the
 * region it serves.
 */
import type { SharedProjectCatalog } from "@research-video/catalog";
import type {
  CreateItemRequest,
  CreateSourceRequest,
} from "@research-video/contracts";

type Actor = { userId: string; externalSubject: string };

const confirmed = <T>(value: T) => ({ value, state: "confirmed" as const });

export const SAMPLE_PROJECT = {
  name: "Urban Heat Research",
  description: "Research project",
} as const;

/**
 * Each source is added at its design time (the design's fixture times are
 * America/New_York; these are the same instants in UTC).
 */
export const SAMPLE_SOURCES: readonly (CreateSourceRequest & {
  key: string;
  addedAt: string;
})[] = [
  {
    key: "cooling-centers",
    addedAt: "2026-11-19T22:10:00.000Z",
    kind: "web_page",
    bibliography: {
      title: confirmed(
        "Heat advisory FAQ: when Northfield opens cooling centers",
      ),
      publisher: confirmed("northfield.gov"),
      url: confirmed("https://northfield.example/heat-advisory-faq"),
    },
    details: {},
  },
  {
    key: "watering-contract",
    addedAt: "2026-11-18T13:40:00.000Z",
    kind: "web_page",
    bibliography: {
      title: confirmed(
        "Council trims the street-tree watering contract by a third",
      ),
      publication: confirmed("Northfield Ledger"),
      authors: confirmed(["Sam Okafor"]),
      url: confirmed("https://ledger.example/watering-contract"),
    },
    details: {},
  },
  {
    key: "council-hearing",
    addedAt: "2026-11-17T21:00:00.000Z",
    kind: "youtube",
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    },
    bibliography: {
      title: confirmed(
        "City council budget hearing on street-tree maintenance, watering contracts and cooling-center hours (Session 2 of 3)",
      ),
    },
    details: {},
  },
  {
    key: "photo-essay",
    addedAt: "2026-11-17T14:50:00.000Z",
    kind: "web_page",
    bibliography: {
      title: confirmed("Photo essay: Fairmount after the planting"),
      publication: confirmed("Heat Island Weekly"),
      url: confirmed("https://heatislandweekly.example/photo-essay"),
    },
    details: {},
  },
  {
    key: "shade-came-back",
    addedAt: "2026-11-15T16:00:00.000Z",
    kind: "web_page",
    bibliography: {
      title: confirmed("The block where the shade came back"),
      publication: confirmed("Heat Island Weekly"),
      authors: confirmed(["Priya Natarajan"]),
      url: confirmed("https://heatislandweekly.example/fairmount-shade"),
    },
    details: {},
  },
  {
    key: "civic-history",
    addedAt: "2026-11-13T18:40:00.000Z",
    kind: "offline",
    bibliography: {
      title: confirmed("Shade: A Civic History"),
      authors: confirmed(["Ana Whitcomb"]),
      publisher: confirmed("Northfield Press"),
      date: confirmed("2023"),
    },
    details: { subtype: "book" },
  },
  // The rest of the design's ten sources (RS-DF-11, #254): the Sources count
  // reads "10 sources" on both sides.
  {
    key: "thermal-map",
    addedAt: "2026-11-14T14:00:00.000Z",
    kind: "image",
    bibliography: {
      title: confirmed("Thermal map, Fairmount block, July.png"),
    },
    details: { width: 2400, height: 1600 },
  },
  {
    key: "ortiz-interview",
    addedAt: "2026-11-12T17:50:00.000Z",
    kind: "audio",
    bibliography: { title: confirmed("Interview, Dr. Lena Ortiz (raw).m4a") },
    details: { durationMs: 2_530_000 },
  },
  {
    key: "heat-wave-interview",
    addedAt: "2026-08-26T15:30:00.000Z",
    kind: "youtube",
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "Fx3kW9qLm2A",
      canonicalUrl: "https://www.youtube.com/watch?v=Fx3kW9qLm2A",
    },
    bibliography: {
      title: confirmed("Entrevista sobre olas de calor urbano"),
    },
    details: { durationMs: 1_427_000 },
  },
  {
    key: "reflective-roofs",
    addedAt: "2026-08-21T14:00:00.000Z",
    kind: "youtube",
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: "Rf7pT2vNc8E",
      canonicalUrl: "https://www.youtube.com/watch?v=Rf7pT2vNc8E",
    },
    bibliography: {
      title: confirmed(
        "Cooling cities with reflective roofs: what four blocks of street measurements taught us about canopy, pavement and cooling-center hours",
      ),
    },
    details: { durationMs: 862_000 },
  },
];

/** A second project member, who wrote the video's Why added note (r14 s1). */
export const SAMPLE_MEMBER = {
  subject:
    "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#fidelity-jun-park",
  name: "Jun Park",
  email: "jun.park@example.test",
} as const;

/**
 * Why added notes, as the design shows them. The web app has no write path
 * for them yet (they come from the Chrome extension), so the seed stores them
 * directly.
 */
export const SAMPLE_REASONS = [
  {
    source: "reflective-roofs",
    text: "Main explainer for the cooling segment. The 11\u00B0 canopy figure matches the city\u2019s 2025 survey. Keep the street ambience at 1:43 for the transition.",
    updatedAt: "2026-11-17T15:00:00.000Z",
  },
] as const;

/** Maya Chen, who saved the video's second moment (r14 MOMENTS m2). */
export const SAMPLE_MOMENT_AUTHOR = {
  subject:
    "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#fidelity-maya-chen",
  name: "Maya Chen",
  email: "maya.chen@example.test",
} as const;

/**
 * Saved moments on the video, as the design shows them (r14 MOMENTS m1 and
 * m2; the transport's "2 moments" link, RS-DF-13b). Only the Chrome
 * extension writes them, so the seed stores them directly.
 */
export const SAMPLE_MOMENTS = [
  {
    id: "5d0c6a52-4f7e-4a39-9f43-0d3c1b2a7e01",
    source: "reflective-roofs",
    timecodeMs: 103_000,
    note: "Street ambience for the transition",
    by: SAMPLE_MEMBER,
    createdAt: "2026-11-17T15:00:00.000Z",
  },
  {
    id: "5d0c6a52-4f7e-4a39-9f43-0d3c1b2a7e02",
    source: "reflective-roofs",
    timecodeMs: 127_000,
    note: null,
    by: SAMPLE_MOMENT_AUTHOR,
    createdAt: "2026-11-18T15:00:00.000Z",
  },
] as const;

type SeedQuery = {
  query(sql: string, parameters: unknown[]): Promise<unknown>;
};

export const SAMPLE_ITEMS: readonly (Omit<CreateItemRequest, "sourceId"> & {
  source: string;
  /** The design's logged time, when a region shows it. */
  loggedAt?: string;
})[] = [
  {
    source: "shade-came-back",
    kind: "quote",
    content: {
      text: "The temperature on the block dropped as soon as the canopy filled in.",
      speaker: "Elena Vega",
      speakerTitle: "block association organizer",
    },
    topics: ["Canopy"],
    notes: "",
  },
  // r14's Q-0011, the Library row region (RS-DF-19, #262).
  {
    source: "civic-history",
    loggedAt: "2026-11-13T19:00:00.000Z",
    kind: "quote",
    content: {
      text: "A street tree is the cheapest air conditioner a city will ever buy, and the slowest to install.",
      location: "p. 88",
    },
    topics: ["Canopy"],
    notes: "",
  },
];

/** Create the sample project for `actor`. Runs once, in order, at host start. */
export async function seedSampleProject(
  catalog: SharedProjectCatalog,
  actor: Actor,
  /** Pins the catalog clock to a time, or releases it with null. */
  pinClock: (time: string | null) => void,
  /** The catalog's database, for records the catalog cannot write yet. */
  database: SeedQuery,
) {
  const project = await catalog.createProject(actor, {
    ...SAMPLE_PROJECT,
    kind: "shared",
  });
  const ids = new Map<string, string>();
  // Listed as the design shows them, newest first; created oldest first.
  for (const { key, addedAt, ...source } of [...SAMPLE_SOURCES].reverse()) {
    pinClock(addedAt);
    const created = await catalog.library.createSource(
      actor,
      project.id,
      source,
    );
    ids.set(key, created.id);
  }
  pinClock(null);
  const member = await catalog.registerVerifiedSubject(
    SAMPLE_MEMBER.subject,
    SAMPLE_MEMBER.name,
    {
      email: SAMPLE_MEMBER.email,
      observedAt: new Date(SAMPLE_REASONS[0].updatedAt),
    },
  );
  await catalog.addMember(actor, project.id, member.id, "researcher");
  const momentAuthor = await catalog.registerVerifiedSubject(
    SAMPLE_MOMENT_AUTHOR.subject,
    SAMPLE_MOMENT_AUTHOR.name,
    {
      email: SAMPLE_MOMENT_AUTHOR.email,
      observedAt: new Date(SAMPLE_MOMENTS[1].createdAt),
    },
  );
  await catalog.addMember(actor, project.id, momentAuthor.id, "researcher");
  const authors = new Map<string, string>([
    [SAMPLE_MEMBER.subject, member.id],
    [SAMPLE_MOMENT_AUTHOR.subject, momentAuthor.id],
  ]);
  for (const moment of SAMPLE_MOMENTS)
    await database.query(
      `INSERT INTO youtube_source_moments
         (id, project_id, source_id, timecode_ms, note, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        moment.id,
        project.id,
        ids.get(moment.source),
        moment.timecodeMs,
        moment.note,
        authors.get(moment.by.subject),
        moment.createdAt,
      ],
    );
  for (const reason of SAMPLE_REASONS)
    await database.query(
      `UPDATE library_sources
       SET youtube_reason=$3, youtube_reason_updated_by=$4,
         youtube_reason_updated_at=$5, version=version+1
       WHERE project_id=$1 AND id=$2`,
      [
        project.id,
        ids.get(reason.source),
        reason.text,
        member.id,
        reason.updatedAt,
      ],
    );
  for (const { source, loggedAt, ...item } of SAMPLE_ITEMS) {
    const sourceId = ids.get(source);
    if (!sourceId)
      throw new Error(`sample item names unknown source ${source}`);
    pinClock(loggedAt ?? null);
    await catalog.library.createItem(actor, project.id, {
      ...item,
      sourceId,
    } as CreateItemRequest);
  }
  pinClock(null);
  return project;
}

import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
/**
 * Fixed sample data for the design-fidelity app host (RS-DF-01, #249). It
 * follows the r14 design's own fixture project, "Urban Heat Research", so the
 * app and the design show the same records. Everything here is synthetic.
 * Later RS-DF tickets extend it state by state; change it only with the
 * region it serves.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  CreateClaimedTranscriptUploadInput,
  SharedProjectCatalog,
} from "@research-video/catalog";
import { prepareStill } from "@research-video/media/still-images";
import {
  audioPeakCount,
  TranscriptionJobPayloadSchema,
  type ClaimedTranscriptionJob,
  type CreateItemRequest,
  type CreateSourceRequest,
} from "@research-video/contracts";

type Actor = { userId: string; externalSubject: string };

const confirmed = <T>(value: T) => ({ value, state: "confirmed" as const });

export const SAMPLE_PROJECT = {
  name: "Urban Heat Research",
  description: "Research project",
} as const;

/** The article's paragraphs, as Capture Frame r13's ART_P has them. */
export const SAMPLE_ARTICLE = [
  "On Fairmount Street, the afternoon used to start at noon. By one o'clock the pavement was too hot to cross barefoot, and by three the bus shelter was empty. Residents timed their errands around the heat the way other neighborhoods time them around traffic.",
  "In 2021 the block association planted forty-two street trees in a single weekend. Nobody expected the change to be measurable within three summers. \u201CWe measured it anyway, because the city kept asking us to prove it,\u201D said Marisol Vega, who organized the planting.",
  "Surface temperatures under the new canopy now run eleven degrees cooler on the hottest afternoons. The bus shelter has a bench again, and people use it. The city's heat plan cites the block as a model, though it has not funded a second one.",
  "Vega is blunt about what comes next. \u201CShade is infrastructure,\u201D she said. \u201CIf it only happens where people have a free weekend, it isn't policy.\u201D The association has asked the council for a maintenance budget before the next heat season.",
  "Other blocks have tried to copy the model with less success. On Harmon Avenue, the trees went in during a dry spring, and a third of them died before anyone was assigned to water them. \u201CPlanting is the easy part,\u201D said Theo Grant, who chairs the neighborhood\u2019s public works committee. \u201CThe second and third summers decide whether you get shade or a row of stakes.\u201D The council has since asked the parks department to report on survival rates for every planting it funds.",
] as const;

/**
 * Each source is added at its design time (the design's fixture times are
 * America/New_York; these are the same instants in UTC).
 */
export const SAMPLE_SOURCES: readonly (CreateSourceRequest & {
  key: string;
  addedAt: string;
  creator: "self" | "jun" | "maya";
})[] = [
  {
    key: "cooling-centers",
    creator: "jun",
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
    creator: "maya",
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
    // r14 s11, the paywalled page whose text was not found (jump "failed").
    details: { extraction: { status: "failed", reason: "blocked" } },
  },
  {
    key: "council-hearing",
    creator: "maya",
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
    details: { durationMs: 9_667_000 },
  },
  {
    key: "photo-essay",
    creator: "self",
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
    creator: "maya",
    addedAt: "2026-11-15T16:00:00.000Z",
    kind: "web_page",
    bibliography: {
      title: confirmed("The block where the shade came back"),
      publication: confirmed("Heat Island Weekly"),
      authors: confirmed(["Priya Natarajan"]),
      date: confirmed("12 Aug 2026"),
      url: confirmed("https://heatislandweekly.example/fairmount-shade"),
    },
    // Capture Frame r13's article (ART_P), the r14 jump "article" (RS-DF-15).
    details: {
      extraction: { status: "ready", text: SAMPLE_ARTICLE.join("\n\n") },
    },
  },
  {
    key: "civic-history",
    creator: "self",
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
    creator: "self",
    addedAt: "2026-11-14T14:00:00.000Z",
    kind: "image",
    bibliography: {
      title: confirmed("Thermal map, Fairmount block, July.png"),
    },
    details: { width: 2400, height: 1600 },
  },
  {
    key: "ortiz-interview",
    creator: "self",
    addedAt: "2026-11-12T17:50:00.000Z",
    kind: "audio",
    bibliography: { title: confirmed("Interview, Dr. Lena Ortiz (raw).m4a") },
    // The design says 42:10, over Research's 30-minute kept-audio limit
    // (MaxAudioDurationMs). RS-DF-18 keeps it at that limit so the audio can
    // be published and opened; the difference is named for the Producer.
    details: { durationMs: 1_800_000 },
  },
  {
    key: "heat-wave-interview",
    creator: "jun",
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
    details: { durationMs: 1_427_000, sourceLanguage: "es" },
  },
  {
    key: "reflective-roofs",
    creator: "self",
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

/**
 * The video's logged clips, as r14 ITEMS RC-0120 to RC-0131 show them in the
 * rail (RS-DF-13c): range, words (or, with no speech, what is on screen), who
 * logged it and when (09:00 in New York is 14:00 UTC). The app logs a YouTube
 * clip only from its transcript, which the sample does not have until 13d, so
 * the seed stores them directly; the API reads them as it reads any clip.
 */
export const SAMPLE_VIDEO_CLIPS = [
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0120",
    by: SAMPLE_MOMENT_AUTHOR,
    loggedAt: "2026-11-16T15:00:00.000Z",
    content: {
      startMs: 22_200,
      endMs: 33_300,
      text: "The instruments were cheap and the method was boring: walk the same four blocks at the same three times of day, every day, and write the number down.",
    },
    notes: "",
  },
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0121",
    by: SAMPLE_MOMENT_AUTHOR,
    loggedAt: "2026-11-16T15:20:00.000Z",
    content: {
      startMs: 42_500,
      endMs: 48_400,
      text: "It is a block-by-block phenomenon, and two streets over you get a different summer.",
    },
    notes: "",
  },
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0129",
    by: SAMPLE_MEMBER,
    loggedAt: "2026-11-17T14:00:00.000Z",
    content: { startMs: 106_650, endMs: 114_650 },
    notes: "Survey crew crossing at the bus shelter, wide shot, no speech",
  },
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0128",
    by: SAMPLE_MEMBER,
    loggedAt: "2026-11-17T14:30:00.000Z",
    content: {
      startMs: 127_000,
      endMs: 135_600,
      text: "Plant early, plant on the west side of the street, and keep the cooling centers open past midnight during an advisory.",
    },
    notes: "",
  },
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0130",
    by: SAMPLE_MEMBER,
    loggedAt: "2026-11-18T21:00:00.000Z",
    content: {
      startMs: 161_100,
      endMs: 166_700,
      text: "In the meantime the cooling centers carry the load, and they close at nine.",
    },
    notes: "",
  },
  {
    id: "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0131",
    // The signed-in member (the design's "You").
    by: null,
    loggedAt: "2026-11-19T14:00:00.000Z",
    content: {
      startMs: 74_600,
      endMs: 80_700,
      text: "The block with the tree canopy ran eleven degrees cooler than the block without it,",
    },
    notes: "",
  },
] as const;

type SeedQuery = {
  query(sql: string, parameters: unknown[]): Promise<unknown>;
};

export const SAMPLE_ITEMS: readonly (Omit<CreateItemRequest, "sourceId"> & {
  source: string;
  /** Who logged it, when not the signed-in member. */
  by?: "jun" | "maya";
  /** The design's logged time, when a region shows it. */
  loggedAt?: string;
})[] = [
  // r14 Q-0004, Q-0006, Q-0007 and Q-0010, the article's logged quotes
  // (RS-DF-15, #258), oldest first.
  {
    source: "shade-came-back",
    by: "jun",
    loggedAt: "2026-11-16T14:20:00.000Z",
    kind: "quote",
    content: {
      text: "Residents timed their errands around the heat the way other neighborhoods time them around traffic.",
      location: "\u00B61",
    },
    topics: [],
    notes: "",
  },
  {
    source: "shade-came-back",
    by: "maya",
    loggedAt: "2026-11-17T16:05:00.000Z",
    kind: "quote",
    content: {
      text: "The association has asked the council for a maintenance budget before the next heat season.",
      location: "\u00B64",
    },
    topics: [],
    notes: "",
  },
  {
    source: "shade-came-back",
    by: "maya",
    loggedAt: "2026-11-18T19:10:00.000Z",
    kind: "quote",
    content: {
      text: "\u201CWe measured it anyway, because the city kept asking us to prove it,\u201D said Marisol Vega, who organized the planting.",
      speaker: "Marisol Vega",
      speakerTitle: "block association organizer",
      location: "\u00B62",
    },
    topics: [],
    notes: "",
  },
  {
    source: "shade-came-back",
    loggedAt: "2026-11-19T15:30:00.000Z",
    kind: "quote",
    content: {
      text: "\u201CShade is infrastructure,\u201D she said. \u201CIf it only happens where people have a free weekend, it isn't policy.\u201D",
      speaker: "Marisol Vega",
      location: "\u00B64",
    },
    topics: [],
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
    topics: [],
    notes: "",
  },
];

/**
 * Kept stills, as r14 ITEMS S-0003 (the Library still detail, RS-DF-17,
 * #260): the design's own picture, kept through the app's still pipeline
 * (prepareStill, then the catalog's checksummed publish) on the image source.
 */
export const SAMPLE_STILLS = [
  {
    source: "thermal-map",
    loggedAt: "2026-11-14T14:02:00.000Z",
    file: new URL(
      "../../docs/design/claude-design/r14/assets/research-thermal-fairmount-july.png",
      import.meta.url,
    ),
    title: "Thermal map, Fairmount block, July.png",
    altText: "Thermal map of the Fairmount block",
  },
] as const;

/**
 * The interview's kept audio (RS-DF-18, #261), published through the
 * catalog's own audio path so the Sources view opens a real waveform. The
 * waveform is a fixed synthetic shape. The kept recording has the same
 * duration as the manifest, so Sound transport is genuinely playable.
 */
function sampleAudioAnalysis(durationMs: number) {
  return {
    durationMs,
    peaks: Array.from(
      { length: audioPeakCount(durationMs) },
      (_, index) =>
        Math.round((0.35 + 0.3 * Math.sin(index / 5) ** 2) * 1000) / 1000,
    ),
    playbackDurationMs: durationMs,
    origin: { kind: "url" as const },
    mimeType: "audio/wav" as const,
  };
}

/** Synthetic PCM, 8 kHz, mono, 8-bit; no real recording or external fetch. */
export function sampleAudioPlayback(durationMs: number, silence = false) {
  const dataSize = durationMs * 8;
  const wav = Buffer.alloc(44 + dataSize, 128);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataSize, 40);
  if (!silence) {
    const second = Buffer.from(
      Array.from({ length: 8000 }, (_, i) =>
        Math.round(128 + 32 * Math.sin((i * Math.PI * 440) / 8000)),
      ),
    );
    for (let offset = 44; offset < wav.length; offset += second.length)
      second.copy(wav, offset);
  }
  return wav;
}

/** Create the sample project for `actor`. Runs once, in order, at host start. */
export async function seedSampleProject(
  catalog: SharedProjectCatalog,
  actor: Actor,
  /** Pins the catalog clock to a time, or releases it with null. */
  pinClock: (time: string | null) => void,
  /** The catalog's database, for records the catalog cannot write yet. */
  database: SeedQuery,
  includeAdditionalLibraryDetails = false,
) {
  const project = await catalog.createProject(actor, {
    ...SAMPLE_PROJECT,
    kind: "shared",
  });
  const member = await catalog.registerVerifiedSubject(
    SAMPLE_MEMBER.subject,
    SAMPLE_MEMBER.name,
    {
      email: SAMPLE_MEMBER.email,
      observedAt: new Date(SAMPLE_REASONS[0].updatedAt),
    },
  );
  await inviteAndAcceptFixtureMember(
    catalog,
    actor,
    project.id,
    member.id,
    "researcher",
  );
  const momentAuthor = await catalog.registerVerifiedSubject(
    SAMPLE_MOMENT_AUTHOR.subject,
    SAMPLE_MOMENT_AUTHOR.name,
    {
      email: SAMPLE_MOMENT_AUTHOR.email,
      observedAt: new Date(SAMPLE_MOMENTS[1].createdAt),
    },
  );
  await inviteAndAcceptFixtureMember(
    catalog,
    actor,
    project.id,
    momentAuthor.id,
    "researcher",
  );
  const creators: Record<(typeof SAMPLE_SOURCES)[number]["creator"], Actor> = {
    self: actor,
    jun: { userId: member.id, externalSubject: SAMPLE_MEMBER.subject },
    maya: {
      userId: momentAuthor.id,
      externalSubject: SAMPLE_MOMENT_AUTHOR.subject,
    },
  };
  const ids = new Map<string, string>();
  // Listed as the design shows them, newest first; created oldest first.
  for (const { key, addedAt, creator, ...source } of [
    ...SAMPLE_SOURCES,
  ].reverse()) {
    pinClock(addedAt);
    const created =
      source.kind === "audio"
        ? await catalog.library.publishAudio(
            creators[creator],
            project.id,
            { ...source, idempotencyKey: `fidelity-audio:${key}` },
            sampleAudioAnalysis(
              (source.details as { durationMs: number }).durationMs,
            ),
            sampleAudioPlayback(
              (source.details as { durationMs: number }).durationMs,
            ),
          )
        : await catalog.library.createSource(
            creators[creator],
            project.id,
            source,
          );
    ids.set(key, created.id);
  }
  pinClock(null);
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
  for (const clip of SAMPLE_VIDEO_CLIPS)
    await database.query(
      `INSERT INTO library_items
         (id, project_id, source_id, kind, content, notes, created_by,
          created_at, updated_at)
       VALUES ($1, $2, $3, 'clip', $4, $5, $6, $7, $7)`,
      [
        clip.id,
        project.id,
        ids.get("reflective-roofs"),
        JSON.stringify(clip.content),
        clip.notes,
        clip.by ? authors.get(clip.by.subject) : actor.userId,
        clip.loggedAt,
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
  for (const { source, loggedAt, by, ...item } of SAMPLE_ITEMS) {
    const sourceId = ids.get(source);
    if (!sourceId)
      throw new Error(`sample item names unknown source ${source}`);
    pinClock(loggedAt ?? null);
    await catalog.library.createItem(by ? creators[by] : actor, project.id, {
      ...item,
      sourceId,
    } as CreateItemRequest);
  }
  // These two pending comparisons have their own isolated fixture mode.
  // Do not change the list order/count in existing locked captures.
  if (includeAdditionalLibraryDetails) {
    pinClock("2026-11-12T18:10:00.000Z");
    await catalog.library.createItem(actor, project.id, {
      sourceId: ids.get("ortiz-interview")!,
      kind: "audio",
      content: {
        title: "Heat doesn’t land evenly",
        text: "Heat doesn’t land evenly. It lands on the blocks that already had the least.",
        startMs: 760_000,
        endMs: 787_000,
      },
      topics: [],
      notes: "",
    });
    // Like SAMPLE_VIDEO_CLIPS, this is a historical saved excerpt, not a
    // request to download media or create a new YouTube selection.
    await database.query(
      `INSERT INTO library_items
         (id, project_id, source_id, kind, content, notes, created_by,
          created_at, updated_at)
       VALUES ($1, $2, $3, 'clip', $4, '', $5, $6, $6)`,
      [
        "6e1d7b63-2a4f-4c0e-8b5d-3f2a9c1e0138",
        project.id,
        ids.get("heat-wave-interview"),
        JSON.stringify({
          startMs: 561_000,
          endMs: 584_000,
          text: "el asfalto guarda el calor todo el día y lo devuelve a la calle después de las siete de la tarde",
        }),
        actor.userId,
        "2026-08-26T16:10:00.000Z",
      ],
    );
  }
  for (const still of SAMPLE_STILLS) {
    const bytes = readFileSync(still.file);
    pinClock(still.loggedAt);
    await catalog.library.publishStill(actor, project.id, {
      metadata: {
        title: still.title,
        altText: still.altText,
        topics: [],
        idempotencyKey: `fidelity-still:${still.title}`,
      },
      images: await prepareStill(bytes),
      provenance: {
        kind: "file",
        altText: still.altText,
        inputSha256: createHash("sha256").update(bytes).digest("hex"),
      },
      source: { id: ids.get(still.source)! },
    });
  }
  pinClock(null);
  return {
    project,
    pageSourceId: ids.get("shade-came-back")!,
    hearingSourceId: ids.get("council-hearing")!,
  };
}

/**
 * The project's keywords, as the design's PROJECT_KW (Capture Frame r13 line
 * 146), and the video's transcript (lines 165–186): its sentences, pauses and
 * the word times its own formula gives. Both are added through the catalog's
 * own paths: a reviewed keyword suggestion, and a published transcript bundle
 * (staged upload, checksummed objects, transactional finalize). RS-DF-13d.
 */
export const SAMPLE_KEYWORDS = [
  "Heat island",
  "Canopy",
  "Pavement",
  "Bus shelter",
  "Cooling centers",
  "Public health",
  "Council",
  "Street trees",
  "Adaptation",
] as const;

/** [sentence, pause after it in seconds]; a null sentence is 20 s of no speech. */
export const SAMPLE_TRANSCRIPT: readonly (readonly [string | null, number])[] =
  [
    [
      "We started this on the hottest week of the year, which in hindsight was the only honest way to do it.",
      0.4,
    ],
    [
      "The instruments were cheap and the method was boring: walk the same four blocks at the same three times of day, every day, and write the number down.",
      1.1,
    ],
    [
      "The first thing anyone notices is that the heat island effect is not evenly distributed inside a neighborhood.",
      0.3,
    ],
    [
      "It is a block-by-block phenomenon, and two streets over you get a different summer.",
      2.4,
    ],
    [
      "The adaptation money went to the roofs first because the math was simple to explain to a council.",
      0.3,
    ],
    [
      "Reflective coatings are cheap per square metre, and the shade argument only lands when you can show the same block twice, once at noon and once after dark.",
      0.9,
    ],
    ["We measured it twice in the same afternoon.", 0.8],
    [
      "The block with the tree canopy ran eleven degrees cooler than the block without it, and that gap held until well after sunset.",
      0.9,
    ],
    ["Public health data made the same point from the other direction.", 0.4],
    [
      "Emergency calls cluster in the evening, after the pavement has been storing energy all day.",
      0.3,
    ],
    [
      "The canopy gap shows up in those calls before it shows up in a plan.",
      0.6,
    ],
    [null, 0.6],
    ["So the recommendation ends up being unglamorous.", 0.5],
    [
      "Plant early, plant on the west side of the street, and keep the cooling centers open past midnight during an advisory.",
      1.6,
    ],
    ["Nobody on the council argued with the temperatures.", 0.4],
    [
      "The argument was about who pays for the trees and who waters them for the first three summers.",
      0.6,
    ],
    [
      "Two of the blocks on the survey had already lost trees to the last drought.",
      0.3,
    ],
    [
      "The replacements were smaller and the canopy will take a decade to close again.",
      0.4,
    ],
    [
      "In the meantime the cooling centers carry the load, and they close at nine.",
      0.3,
    ],
    ["That is the gap the recommendation is trying to close.", 0],
  ];

type Store = {
  put(input: {
    key: string;
    bytes: Uint8Array;
    contentType: string;
    sha256: string;
  }): Promise<{ versionId: string }>;
};

/** Add the sample keywords and publish, or queue the video for a controlled release. */
export async function seedSampleTranscript(
  catalog: SharedProjectCatalog,
  actor: Actor,
  projectId: string,
  store: Store,
  sha256: (bytes: Uint8Array) => string,
  pending = false,
) {
  let set = (await catalog.listProjectKeywords(actor, projectId))
    .keywordSetVersion;
  for (const label of SAMPLE_KEYWORDS) {
    const suggested = await catalog.suggestProjectKeyword(actor, projectId, {
      proposedLabel: label,
      language: "en",
      phrase: label,
      idempotencyKey: `fidelity-keyword:${label}`,
    });
    if (suggested.resolution === "already_approved") continue;
    set = (
      await catalog.reviewProjectKeywordSuggestion(
        actor,
        projectId,
        suggested.suggestion.id,
        {
          action: "approve",
          expectedSuggestionVersion: suggested.suggestion.version,
          expectedKeywordSetVersion: set,
          idempotencyKey: `fidelity-keyword-review:${label}`,
        },
      )
    ).keywordSetVersion;
  }

  const roofs = SAMPLE_SOURCES.find(({ key }) => key === "reflective-roofs")!;
  const youtubeVideoId = roofs.sourceIdentity!.providerMediaId;
  const metadata = {
    youtubeVideoId,
    canonicalUrl: roofs.sourceIdentity!.canonicalUrl,
    title: roofs.bibliography.title!.value as string,
    durationMs: 862_000,
    sourceLanguage: "en",
  };
  const video = await catalog.addVideo(actor, projectId, metadata);
  if (!pending) {
    await publishSampleTranscript(
      catalog,
      actor,
      projectId,
      store,
      sha256,
      video,
    );
    return;
  }

  const batch = await catalog.createTranscriptionBatch(actor, {
    projectId,
    name: "Video recheck transcript",
    options: {
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "force-generate",
      executionLocation: "local",
      priority: "normal",
    },
    items: [
      {
        ...metadata,
        inputIndex: 0,
        input: metadata.canonicalUrl,
        status: "ready",
        processingNeed: "transcription",
      },
    ],
  });
  const item = batch.items[0];
  if (
    item?.state !== "queued" ||
    item.catalogVideoId !== video.id ||
    !item.jobId
  )
    throw new Error("Expected a queued transcription for the sample video");
  return async () => {
    const claimed = await catalog.claimTranscriptionJob(actor, "local", 600);
    if (!claimed || claimed.job.id !== item.jobId)
      throw new Error("Expected to claim the sample transcription");
    await publishSampleTranscript(
      catalog,
      actor,
      projectId,
      store,
      sha256,
      video,
      claimed,
    );
  };
}

async function publishSampleTranscript(
  catalog: SharedProjectCatalog,
  actor: Actor,
  projectId: string,
  store: Store,
  sha256: (bytes: Uint8Array) => string,
  video: { id: string; youtubeVideoId: string },
  claimed?: ClaimedTranscriptionJob,
) {
  const { youtubeVideoId } = video;
  // The design's word times (line 182): each word 0.16 s + 0.045 s a letter,
  // 0.04 s apart, rounded to tenths; a pause after each sentence.
  const trackId = "7a3c2e10-5b1d-4e8f-9c2a-0d13a0000001";
  const segments: object[] = [];
  const tokens: object[] = [];
  let t = 14;
  SAMPLE_TRANSCRIPT.forEach(([text, pause]) => {
    if (!text) {
      t += 20 + pause;
      return;
    }
    const segmentId = `7a3c2e10-5b1d-4e8f-9c2a-0d13b${String(segments.length).padStart(7, "0")}`;
    const first = tokens.length;
    let startMs = 0;
    let endMs = 0;
    for (const word of text.split(/\s+/)) {
      const d = 0.16 + 0.045 * word.length;
      const s = Math.round(t * 10) * 100;
      const e = Math.round((t + d) * 10) * 100;
      if (tokens.length === first) startMs = s;
      endMs = e;
      tokens.push({
        id: `7a3c2e10-5b1d-4e8f-9c2a-${String(tokens.length).padStart(12, "0")}`,
        segmentId,
        ordinal: tokens.length,
        text: word,
        startMs: s,
        endMs: e,
      });
      t += d + 0.04;
    }
    segments.push({
      id: segmentId,
      trackId,
      ordinal: segments.length,
      startMs,
      endMs,
      text,
    });
    t += pause;
  });
  const transcript = {
    track: {
      id: trackId,
      videoId: youtubeVideoId,
      language: "en",
      kind: "english",
      source: claimed ? "generated" : "youtube-manual",
      provider: "fidelity-sample",
      timingPrecision: "word",
      schemaVersion: 1,
      contentSha256: "0".repeat(64),
      version: 1,
    },
    segments,
    tokens,
  };
  const uploadRequest: CreateClaimedTranscriptUploadInput = {
    lineageId: "7a3c2e10-5b1d-4e8f-9c2a-0d13a0000002",
    version: 1,
    artifactTypes: ["english-normalized", "english-srt"],
  };
  const claim = claimed
    ? { jobId: claimed.job.id, attempt: claimed.lease.attempt }
    : undefined;
  const languageDecision = claimed
    ? TranscriptionJobPayloadSchema.parse(claimed.job.payload).languageDecision
    : undefined;
  const grant = claim
    ? await catalog.createClaimedTranscriptUpload(
        actor,
        claim.jobId,
        claim.attempt,
        uploadRequest,
      )
    : await catalog.createTranscriptUpload(actor, {
        ...uploadRequest,
        projectId,
        catalogVideoId: video.id,
      });
  const upload = async <
    T extends "english-normalized" | "english-srt" | "manifest",
  >(
    type: T,
    text: string,
  ) => {
    const target = grant.targets.find((item) => item.type === type)!;
    const bytes = new TextEncoder().encode(text);
    const hash = sha256(bytes);
    const stored = await store.put({
      key: target.objectKey,
      bytes,
      contentType:
        type === "english-srt" ? "application/x-subrip" : "application/json",
      sha256: hash,
    });
    return {
      type,
      objectKey: target.objectKey,
      objectVersionId: stored.versionId,
      byteSize: bytes.length,
      sha256: hash,
    };
  };
  const normalized = await upload(
    "english-normalized",
    JSON.stringify(transcript),
  );
  const srt = await upload(
    "english-srt",
    "1\n00:00:14,000 --> 00:00:20,000\nWe started this\n",
  );
  const transcriptId = "7a3c2e10-5b1d-4e8f-9c2a-0d13a0000003";
  const manifest = await upload(
    "manifest",
    JSON.stringify({
      schemaVersion: 1,
      id: transcriptId,
      projectId,
      catalogVideoId: video.id,
      videoId: youtubeVideoId,
      lineageId: grant.lineageId,
      version: 1,
      sourceLanguage: "en",
      targetLanguage: "en",
      timingPrecision: "word",
      provider: "fidelity-sample",
      normalizationSchemaVersion: 1,
      jobId: grant.jobId,
      createdBy: actor.userId,
      createdAt: "2026-08-21T14:30:00.000Z",
      ...(languageDecision ? { languageDecision } : {}),
      artifacts: [normalized, srt],
    }),
  );
  await catalog.finalizeTranscript(
    actor,
    {
      uploadId: grant.uploadId,
      idempotencyKey: `fidelity:${transcriptId}`,
      manifest,
    },
    claim,
  );
}

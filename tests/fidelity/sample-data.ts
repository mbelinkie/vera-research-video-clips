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

export const SAMPLE_ITEMS: readonly (Omit<CreateItemRequest, "sourceId"> & {
  source: string;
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
  {
    source: "civic-history",
    kind: "quote",
    content: {
      text: "Shade was once treated as a public utility, planned like water.",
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
  for (const { source, ...item } of SAMPLE_ITEMS) {
    const sourceId = ids.get(source);
    if (!sourceId)
      throw new Error(`sample item names unknown source ${source}`);
    await catalog.library.createItem(actor, project.id, {
      ...item,
      sourceId,
    } as CreateItemRequest);
  }
  return project;
}

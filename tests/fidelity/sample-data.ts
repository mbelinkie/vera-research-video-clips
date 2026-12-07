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

export const SAMPLE_SOURCES: readonly (CreateSourceRequest & {
  key: string;
})[] = [
  {
    key: "cooling-centers",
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
    kind: "offline",
    bibliography: {
      title: confirmed("Shade: A Civic History"),
      authors: confirmed(["Ana Whitcomb"]),
      publisher: confirmed("Northfield Press"),
      date: confirmed("2023"),
    },
    details: {},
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
) {
  const project = await catalog.createProject(actor, {
    ...SAMPLE_PROJECT,
    kind: "shared",
  });
  const ids = new Map<string, string>();
  // Listed as the design shows them, newest first; created oldest first.
  for (const { key, ...source } of [...SAMPLE_SOURCES].reverse()) {
    const created = await catalog.library.createSource(
      actor,
      project.id,
      source,
    );
    ids.set(key, created.id);
  }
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

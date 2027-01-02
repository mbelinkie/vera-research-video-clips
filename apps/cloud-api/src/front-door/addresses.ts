// The closed list of Authoring addresses the front door serves (#287). Matching
// is on the raw request target. Only the dictionary word permits encoding.
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const segments = "(?:/[A-Za-z0-9_-]+)*";

export type AuthoringAddressKind =
  | "page"
  | "asset"
  | "account"
  | "sign-out"
  | "data"
  | "ticket"
  | "live"
  | "preview-byte";
export type AuthoringAddress = Readonly<{
  kind: AuthoringAddressKind;
  methods: readonly string[];
  path: RegExp;
}>;

/** First match wins, so the narrow entries come before the general ones. */
export const authoringAddresses: readonly AuthoringAddress[] = [
  {
    kind: "page",
    methods: ["GET"],
    path: new RegExp(`^/p/(?<project>${uuid})/authoring$`, "u"),
  },
  {
    kind: "asset",
    methods: ["GET"],
    path: /^\/next\/(?:[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.(?:js|css)|fonts\/[A-Za-z-]+\.ttf|saira-extra-condensed-semibold\.ttf|youtube-logo\.svg)$/u,
  },
  {
    kind: "asset",
    methods: ["GET"],
    path: /^\/(?:[a-z0-9][a-z0-9-]*\.(?:js|css)|contracts\/browser\/[a-z0-9][a-z0-9-]*\.js)$/u,
  },
  { kind: "account", methods: ["GET"], path: /^\/authoring\/account$/u },
  {
    kind: "sign-out",
    methods: ["POST"],
    path: /^\/authoring\/account\/sign-out$/u,
  },
  {
    kind: "ticket",
    methods: ["POST"],
    path: new RegExp(
      `^/authoring/projects/(?<project>${uuid})/collaboration-ticket$`,
      "u",
    ),
  },
  {
    kind: "live",
    methods: ["GET"],
    path: new RegExp(
      `^/authoring/projects/(?<project>${uuid})/collaboration$`,
      "u",
    ),
  },
  {
    kind: "data",
    methods: ["DELETE"],
    path: new RegExp(
      `^/authoring/projects/(?<project>${uuid})/(?:agent-pairing-offers|agents)/${uuid}$`,
      "u",
    ),
  },
  {
    kind: "data",
    methods: ["DELETE"],
    path: new RegExp(
      `^/authoring/projects/(?<project>${uuid})/dictionary/words/(?<word>[-A-Za-z0-9_.!~*'()%]+)$`,
      "u",
    ),
  },
  {
    kind: "data",
    methods: ["GET", "POST", "PUT", "PATCH"],
    path: new RegExp(
      `^/authoring/projects/(?<project>${uuid})${segments}$`,
      "u",
    ),
  },
  {
    kind: "data",
    methods: ["GET"],
    path: new RegExp(
      `^/authoring/research/(?<project>${uuid})${segments}$`,
      "u",
    ),
  },
  {
    kind: "preview-byte",
    methods: ["GET"],
    path: /^\/authoring\/script-preview-media\/bytes\/[a-f0-9]{64}\/(?:original|video|sound|photo)$/u,
  },
  {
    // Editing commands name their project in the body. The bare words other
    // tickets or the front door own are not commands.
    kind: "data",
    methods: ["POST"],
    path: /^\/authoring\/(?!(?:account|session|projects|research)(?:\/|$))[a-z][a-z-]*(?:\/undo)?$/u,
  },
  { kind: "data", methods: ["POST"], path: /^\/api\/problem-reports$/u },
];

/** POSTs that only look something up. They use a running place like every other
 * read, but no change allowance: a page sends one for each footage picture. */
const lookups = new RegExp(
  "^/authoring/(?:research-(?:media|library-media|clip-prior-use|footage-overlap|trim-timing)" +
    "|visual-preview|projection|script-preview-media" +
    `|projects/${uuid}/(?:document/page-authoring/(?:compare|job|preview|current|saved-page)` +
    `|research-choices/${uuid}/preview))$`,
  "u",
);

/** Does this Authoring request leave the project as it was? */
export const isLookup = (method: string, { kind, path }: MatchedAddress) =>
  method === "GET" ||
  kind === "ticket" ||
  (method === "POST" && lookups.test(path));

export type MatchedAddress = {
  kind: AuthoringAddressKind;
  project?: string;
  path: string;
};

function isDictionaryWordSegment(segment: string): boolean {
  try {
    const word = decodeURIComponent(segment);
    return word !== "." && word !== ".." && !/[/\\]/u.test(word);
  } catch {
    return false;
  }
}

/** `target` is the request line's own path and query, never a decoded copy. */
export function matchAuthoringAddress(
  method: string,
  target: string,
): MatchedAddress | undefined {
  if (target.length > 2_048 || /[^\x21-\x7e]|[#\\]/u.test(target))
    return undefined;
  const path = target.split("?", 1)[0]!;
  for (const address of authoringAddresses) {
    const match = address.path.exec(path);
    if (!match) continue;
    if (address.kind === "preview-byte" && path !== target) return undefined;
    const word = match.groups?.word;
    if (word !== undefined) {
      // Only DELETE uses this entry. Other methods use the usual project paths.
      if (method !== "DELETE") continue;
      if (!isDictionaryWordSegment(word)) return undefined;
    }
    if (!address.methods.includes(method)) return undefined;
    const project = match.groups?.project;
    return { kind: address.kind, path, ...(project ? { project } : {}) };
  }
  return undefined;
}

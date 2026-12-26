import { randomUUID } from "node:crypto";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type { CloudDatabase } from "@research-video/db-cloud";
import type {
  AssignableProjectRole,
  AuthenticatedActor,
} from "@research-video/contracts";
import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";

// TL1104 shell r2 PPL, LONGP, BASE and MEM20. These are isolated synthetic
// accounts, never actual recipients. The ordinary Research sample is separate.
const SUBJECT_PREFIX =
  "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#fidelity-";
const people = {
  "shell-owner": ["Alex Rivera", "alex@harborlights.org"],
  "shell-producer": ["Mira Chen", "mira@harborlights.org"],
  "shell-editor": ["Jonah Lee", "jonah@harborlights.org"],
  "shell-researcher": ["Wren Okafor", "wren@harborlights.org"],
  "shell-viewer": ["Dana Reyes", "dana@harborlights.org"],
  "shell-sam": ["Sam Ortiz", "sam@harborlights.org"],
  "shell-priya": ["Priya Nair", "priya@harborlights.org"],
  "shell-leah": ["Leah Brooks", "leah.brooks@tidewater.edu"],
  "shell-femi": ["Femi Adeyemi", "femi@harborlights.org"],
  "shell-hana": ["Hana Sato", "hana@harborlights.org"],
  "shell-ines": ["Ines Duarte", "ines@harborlights.org"],
  "shell-kofi": ["Kofi Mensah", "kofi@harborlights.org"],
  "shell-lena": ["Lena Fischer", "lena@harborlights.org"],
  "shell-omar": ["Omar Haddad", "omar@harborlights.org"],
  "shell-ruth": ["Ruth Abbott", "ruth@harborlights.org"],
  "shell-tomas": ["Tomás Ruiz", "tomas@harborlights.org"],
  "shell-yuki": ["Yuki Mori", "yuki@harborlights.org"],
  "shell-ada": ["Ada Lin", "ada.lin@citydesk.news"],
  "shell-ben": ["Ben Whitaker", "ben@harborlights.org"],
  "shell-carla": ["Carla Gómez", "carla@harborlights.org"],
  "shell-long-owner": [
    "Alexandra Rivera-Montgomery Castellanos",
    "alexandra.rivera-montgomery.castellanos@harbor-lights-community-archive.org",
  ],
  "shell-long-researcher": [
    "Wilhelmina Adebayo-Rosenthal-Okafor",
    "wilhelmina.adebayo-rosenthal-okafor@harbor-lights-community-archive.org",
  ],
  "shell-theo": ["Theo Osei", "theo.osei@harbormuseum.org"],
  "shell-invitee": ["Noor Haddad", "noor.haddad@harborlights.org"],
  // Preserve the independent registered/no-project onboarding account.
  "shell-no-project": ["Wren Okafor", "shell-no-project@example.test"],
  "shell-home-empty": ["Alex Rivera", "home-empty@example.test"],
} as const;
type PersonCode = keyof typeof people;

// Both callback and refresh must return the very same subject/email as the
// seed. The unregistered onboarding code is intentionally not in people.
export function fixtureIdentity(code: string) {
  if (code === "shell-new")
    return { subject: SUBJECT_PREFIX + code, email: "shell-new@example.test" };
  if (!Object.hasOwn(people, code)) throw new Error("Unknown fake code");
  return {
    subject: SUBJECT_PREFIX + code,
    email: people[code as PersonCode][1],
  };
}

export function fixtureIdentityForSubject(subject: string) {
  if (!subject.startsWith(SUBJECT_PREFIX))
    throw new Error("Unknown fake subject");
  return fixtureIdentity(subject.slice(SUBJECT_PREFIX.length));
}

const ordinary = [
  ["shell-producer", "administrator"],
  ["shell-editor", "editor"],
  ["shell-researcher", "researcher"],
  ["shell-viewer", "viewer"],
] as const satisfies readonly (readonly [PersonCode, AssignableProjectRole])[];

const extra = [
  ["shell-leah", "editor"],
  ["shell-sam", "editor"],
  ["shell-femi", "researcher"],
  ["shell-hana", "researcher"],
  ["shell-ines", "researcher"],
  ["shell-kofi", "researcher"],
  ["shell-lena", "researcher"],
  ["shell-omar", "researcher"],
  ["shell-priya", "researcher"],
  ["shell-ruth", "researcher"],
  ["shell-tomas", "researcher"],
  ["shell-yuki", "researcher"],
  ["shell-ada", "viewer"],
  ["shell-ben", "viewer"],
  ["shell-carla", "viewer"],
] as const satisfies readonly (readonly [PersonCode, AssignableProjectRole])[];

export async function seedShellFixture(
  catalog: SharedProjectCatalog,
  catalogNow: () => Date,
  pinClock: (time: string | null) => void,
  database: Pick<CloudDatabase, "query">,
) {
  // The pictures compare several stages of one project, all called the same.
  // Nobody can create two such projects any more (#306), so each stage starts
  // under its own name, as a project from before that rule would look.
  const createStage = async (
    owner: AuthenticatedActor,
    description?: string,
  ) => {
    const project = await catalog.createProject(owner, {
      name: "Harbor stage " + randomUUID(),
      ...(description ? { description } : {}),
      kind: "shared",
    });
    await database.query("UPDATE projects SET name=$2 WHERE id=$1", [
      project.id,
      "Harbor Lights Explainer",
    ]);
    return project;
  };
  const accounts = new Map<PersonCode, AuthenticatedActor>();
  async function account(code: PersonCode): Promise<AuthenticatedActor> {
    const existing = accounts.get(code);
    if (existing) return existing;
    const identity = fixtureIdentity(code);
    const user = await catalog.registerVerifiedSubject(
      identity.subject,
      people[code][0],
      { email: identity.email, observedAt: catalogNow() },
    );
    const actor = { userId: user.id, externalSubject: user.externalSubject };
    // The real pending UI and the no-access page display the account handle,
    // not its email. Pin these handles using the normal catalog registration
    // path so repeated captures don't show a new random handle each time.
    const handle = {
      "shell-theo": "theo_osei",
      "shell-invitee": "noor_haddad",
      "shell-sam": "sam_ortiz",
    }[code as string];
    if (handle) await catalog.registerUser(actor, people[code][0], handle);
    accounts.set(code, actor);
    return actor;
  }

  async function harbor({ large = false, long = false, pending = false } = {}) {
    const owner = await account(long ? "shell-long-owner" : "shell-owner");
    const project = await createStage(
      owner,
      "A three-minute explainer on the harbor’s tide lights",
    );
    for (const [code, role] of large ? [...ordinary, ...extra] : ordinary) {
      const member = await account(
        long && code === "shell-researcher" ? "shell-long-researcher" : code,
      );
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        member.userId,
        role,
      );
    }
    if (pending) {
      await account("shell-theo");
      const producer = await account("shell-producer");
      // The design's invitation is a day old: "Invited by Mira Chen · 3 Dec".
      pinClock("2026-12-03T15:00:00.000Z");
      await catalog.createProjectInvitationByEmail(
        producer,
        project.id,
        {
          email: fixtureIdentity("shell-theo").email,
          role: "researcher",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
        () => {},
      );
      pinClock(null);
    }
    return project.id;
  }

  const shellProject = await harbor();
  const largeProject = await harbor({ large: true });
  const longProject = await harbor({ large: true, long: true });
  const pendingProject = await harbor({ pending: true });
  const longPendingProject = await harbor({
    large: true,
    long: true,
    pending: true,
  });
  const firstProject = await createStage(await account("shell-owner"));
  await account("shell-no-project");
  await account("shell-invitee");
  return {
    shellProject,
    firstProject: firstProject.id,
    largeProject,
    longProject,
    pendingProject,
    longPendingProject,
  };
}

// Home is seeded only in a dedicated host mode. The shell Members fixtures
// deliberately have several copies of Harbor and must not enter this list.
export const HOME_FIXTURE_MODES = [
  "home-few",
  "home-many",
  "home-long-name",
  "home-members-popup",
] as const;
export type HomeFixtureMode = (typeof HOME_FIXTURE_MODES)[number];

const homeBase = [
  [
    "harbor",
    "Harbor Lights Explainer",
    "A three-minute explainer on the harbor’s tide lights",
    "shell-owner",
    ordinary,
  ],
  [
    "ferry",
    "Night Ferry Oral Histories",
    "Interviews with the last ferry crews",
    "shell-producer",
    [
      ["shell-owner", "researcher"],
      ["shell-priya", "viewer"],
      ["shell-researcher", "researcher"],
    ],
  ],
  [
    "tidal",
    "Tidal Survey Shorts",
    "Six 60-second cuts for the survey launch",
    "shell-owner",
    [
      ["shell-editor", "editor"],
      ["shell-researcher", "researcher"],
    ],
  ],
  [
    "river",
    "River Flood Recap",
    "Recap of the November flood response",
    "shell-sam",
    [
      ["shell-priya", "researcher"],
      ["shell-owner", "viewer"],
      ["shell-viewer", "viewer"],
    ],
  ],
  [
    "light",
    "Lighthouse Keepers’ Logbooks",
    "Archive research for a longer piece",
    "shell-producer",
    [
      ["shell-owner", "administrator"],
      ["shell-viewer", "researcher"],
    ],
  ],
  ["salt", "Saltmarsh Restoration Pitch", "", "shell-owner", []],
] as const satisfies readonly (readonly [
  string,
  string,
  string,
  PersonCode,
  readonly (readonly [PersonCode, AssignableProjectRole])[],
])[];

const homeExtraNames = [
  "Coastal Erosion Timelapse",
  "Ferry Terminal Restoration",
  "Winter Tide Tables",
  "Harbor Pilots at Night",
  "Shipyard Strike, 1952",
  "Fog Signal Archive",
  "Breakwater Rebuild Update",
  "Oyster Reef Return",
  "Customs House Stories",
  "The Last Lightship",
  "Storm Surge Explained",
  "Dockside Markets",
  "Seawall Vote Explainer",
  "Kelp Forest Survey",
  "Cannery Row Memories",
  "Tugboat Families",
  "Port Expansion Hearing",
  "Marine Radio Voices",
  "Estuary Birds Count",
];

export async function seedHomeFixture(
  catalog: SharedProjectCatalog,
  now: () => Date,
  mode: HomeFixtureMode,
) {
  const accounts = new Map<PersonCode, AuthenticatedActor>();
  const persona = (code: PersonCode): PersonCode =>
    mode === "home-members-popup" && code === "shell-owner"
      ? "shell-long-owner"
      : mode === "home-members-popup" && code === "shell-researcher"
        ? "shell-long-researcher"
        : code;
  async function account(original: PersonCode) {
    const code = persona(original);
    const cached = accounts.get(code);
    if (cached) return cached;
    const identity = fixtureIdentity(code);
    const user = await catalog.registerVerifiedSubject(
      identity.subject,
      people[code][0],
      {
        email: identity.email,
        observedAt: now(),
      },
    );
    const actor = { userId: user.id, externalSubject: user.externalSubject };
    accounts.set(code, actor);
    return actor;
  }
  const records: (readonly [
    string,
    string,
    string,
    PersonCode,
    readonly (readonly [PersonCode, AssignableProjectRole])[],
  ])[] = [...homeBase];
  if (mode === "home-many") {
    for (const [i, name] of homeExtraNames.entries())
      records.push([
        "x" + i,
        name,
        "Sample project " + (i + 7) + " of 25",
        "shell-owner",
        [
          ["shell-producer", "editor"],
          ["shell-researcher", "researcher"],
        ],
      ]);
  }
  const projects: Record<string, string> = {};
  // Metadata update sort is the only real sort available. Create older rows
  // first; do not fake per-mode timestamps, last actors or seen markers.
  for (const [
    key,
    name,
    description,
    ownerCode,
    members,
  ] of records.reverse()) {
    const owner = await account(ownerCode);
    const project = await catalog.createProject(owner, {
      name:
        key === "harbor" && mode === "home-long-name"
          ? "Harbor Lights Explainer: How One Tide Sensor Rewrote the Shoreline Flood Map (Long-form Review Cut)"
          : name,
      description,
      kind: "shared",
    });
    for (const [code, role] of key === "harbor" && mode === "home-members-popup"
      ? [...members, ...extra]
      : members) {
      const member = await account(code);
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        member.userId,
        role,
      );
    }
    projects[key] = project.id;
  }
  await account("shell-home-empty");
  return projects;
}

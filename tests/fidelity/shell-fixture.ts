import { randomUUID } from "node:crypto";
import type { SharedProjectCatalog } from "@research-video/catalog";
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
) {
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
    // The real pending UI displays the account handle, not its email. Pin
    // these two handles using the normal catalog registration path so repeated
    // captures don't show a new random handle each time.
    if (code === "shell-theo" || code === "shell-invitee") {
      await catalog.registerUser(
        actor,
        people[code][0],
        code === "shell-theo" ? "theo_osei" : "noor_haddad",
      );
    }
    accounts.set(code, actor);
    return actor;
  }

  async function harbor({ large = false, long = false, pending = false } = {}) {
    const owner = await account(long ? "shell-long-owner" : "shell-owner");
    const project = await catalog.createProject(owner, {
      name: "Harbor Lights Explainer",
      description: "A three-minute explainer on the harbor’s tide lights",
      kind: "shared",
    });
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
      await catalog.createProjectInvitationByEmail(
        await account("shell-producer"),
        project.id,
        {
          email: fixtureIdentity("shell-theo").email,
          role: "researcher",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
        () => {},
      );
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
  const firstProject = await catalog.createProject(
    await account("shell-owner"),
    {
      name: "Saltmarsh Restoration Pitch",
      kind: "shared",
    },
  );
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

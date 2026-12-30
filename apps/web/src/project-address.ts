/**
 * Research's addresses (#287): `/` is home, `/p/<project>/research` is a project
 * and `?sourceId=` opens one source, or `?libraryItemId=` opens a Library item. The front door redirects the old
 * `/?projectId=…&sourceId=…`; this still reads it, for hosts without a redirect.
 */
import type { AccountSession } from "./account-state.ts";
import {
  parseYouTubeSourceReceipt,
  sourceReceiptReturnTo,
} from "./youtube-source-view.tsx";

import { accountReviewInAddress } from "./account-registration-address.ts";

type Address = Pick<Location, "pathname" | "search">;
const projectPath =
  /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/research$/iu;

export const projectInAddress = ({ pathname }: Address) =>
  projectPath.exec(pathname)?.[1]?.toLowerCase();

export type LibraryAddress = Readonly<{ projectId: string; itemId: string }>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export function libraryInAddress(address: Address): LibraryAddress | undefined {
  const projectId = projectInAddress(address);
  const parameters = new URLSearchParams(address.search);
  const items = parameters.getAll("libraryItemId");
  if (
    !projectId ||
    items.length !== 1 ||
    !uuid.test(items[0]!) ||
    parameters.has("sourceId")
  )
    return undefined;
  return {
    projectId: projectId.toLowerCase(),
    itemId: items[0]!.toLowerCase(),
  };
}

export function libraryAddress({ projectId, itemId }: LibraryAddress): string {
  if (!uuid.test(projectId) || !uuid.test(itemId))
    throw new Error("Invalid Library address.");
  return (
    projectAddress(projectId.toLowerCase()) +
    "?libraryItemId=" +
    itemId.toLowerCase()
  );
}

export function sourceInAddress(address: Address) {
  const project = projectInAddress(address);
  if (!project) return parseYouTubeSourceReceipt(address.search);
  const parameters = new URLSearchParams(address.search);
  parameters.set("projectId", project);
  return parseYouTubeSourceReceipt("?" + parameters.toString());
}

export const projectAddress = (projectId: string, sourceId?: string) =>
  `/p/${encodeURIComponent(projectId)}/research` +
  (sourceId ? `?sourceId=${encodeURIComponent(sourceId)}` : "");

/** Where sign-in should bring this browser back to. */
export function signInReturnTo(address: Address): string {
  const review = accountReviewInAddress(address);
  if (review) return "/?account-review=" + review;
  const library = libraryInAddress(address);
  if (library) return libraryAddress(library);
  const project = projectInAddress(address);
  return project
    ? projectAddress(project, sourceInAddress(address)?.sourceId)
    : sourceReceiptReturnTo(address.pathname, address.search);
}

/** Authoring admits members only. The VERA Administrator may be visiting a
 * project in Research without belonging to it, so offer no link there. */
export const memberProjectId = (project: {
  id: string;
  administratorAccess?: { membershipRole: unknown } | undefined;
}): string | undefined =>
  project.administratorAccess?.membershipRole === null ? undefined : project.id;

/** The owner entry or a verified named outside session may show the mode link.
 * The server independently admits the project on entry. */
export function ownerAuthoringAddress(
  ownerEntry: boolean,
  session: AccountSession | undefined,
  admittedProjectId: string | undefined,
): string | undefined {
  if (
    !session?.authenticated ||
    !session.registered ||
    (!(ownerEntry && session.authoringAvailable === true) &&
      session.namedAuthoringAccess !== true) ||
    session.authoringGated !== false ||
    !admittedProjectId
  )
    return undefined;
  const research = projectAddress(admittedProjectId);
  return projectPath.test(research)
    ? research.replace(/research$/u, "authoring")
    : undefined;
}

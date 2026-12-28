/**
 * Research's addresses (#287): `/` is home, `/p/<project>/research` is a project
 * and `?sourceId=` opens one source in it. The front door redirects the old
 * `/?projectId=…&sourceId=…`; this still reads it, for hosts without a redirect.
 */
import {
  parseYouTubeSourceReceipt,
  sourceReceiptReturnTo,
} from "./youtube-source-view.tsx";

import { accountReviewInAddress } from "./account-registration-address.ts";

type Address = Pick<Location, "pathname" | "search">;
const projectPath =
  /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/research$/iu;

export const projectInAddress = ({ pathname }: Address) =>
  projectPath.exec(pathname)?.[1];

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
  const project = projectInAddress(address);
  return project
    ? projectAddress(project, sourceInAddress(address)?.sourceId)
    : sourceReceiptReturnTo(address.pathname, address.search);
}

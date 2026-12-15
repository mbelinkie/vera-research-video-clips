/** Unsaved URLs from "add web page" that matched an existing source, one per project source. */
export type ReuseDrafts = Readonly<Record<string, string>>;

const key = (projectId: string, sourceId: string) =>
  JSON.stringify([projectId, sourceId]);

export function addReuseDraft(
  drafts: ReuseDrafts,
  projectId: string,
  sourceId: string,
  url: string,
): ReuseDrafts {
  return { ...drafts, [key(projectId, sourceId)]: url };
}

export function reuseDraftUrl(
  drafts: ReuseDrafts,
  projectId: string,
  sourceId: string,
): string | undefined {
  return drafts[key(projectId, sourceId)];
}

export function dismissReuseDraft(
  drafts: ReuseDrafts,
  projectId: string,
  sourceId: string,
): ReuseDrafts {
  const { [key(projectId, sourceId)]: _dropped, ...rest } = drafts;
  return rest;
}

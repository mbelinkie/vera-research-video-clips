import {
  ProjectKeywordCatalogSchema,
  ProjectKeywordSchema,
  normalizeProjectKeywordPhrase,
} from "@research-video/contracts";

export const keywordId = (n: number) =>
  "11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
export const keywordProject = keywordId(1);
export const keywordUser = keywordId(2);
const actor = {
  userId: keywordUser,
  handle: "fixture",
  displayName: "Fixture Member",
};
const time = "2026-11-19T12:00:00.000Z";

export function keywordFixture(
  n: number,
  label: string,
  enabled = true,
  matchCount = 0,
) {
  return ProjectKeywordSchema.parse({
    id: keywordId(n),
    projectId: keywordProject,
    label,
    enabled,
    version: 1,
    createdBy: actor,
    createdAt: time,
    updatedAt: time,
    matchCount,
    sourceCount: matchCount ? 1 : 0,
    aliases: [
      {
        id: keywordId(n + 100),
        projectId: keywordProject,
        keywordId: keywordId(n),
        language: "mul",
        phrase: label,
        normalizedPhrase: normalizeProjectKeywordPhrase(label),
        enabled: true,
        version: 1,
        createdBy: actor,
        createdAt: time,
        updatedAt: time,
      },
    ],
  });
}

export function keywordCatalogFixture(
  keywords = [keywordFixture(10, "Ocean")],
  updating = false,
  version = 1,
) {
  return ProjectKeywordCatalogSchema.parse({
    projectId: keywordProject,
    currentUserId: keywordUser,
    keywordSetVersion: version,
    counts: {
      updating,
      pendingSourceCount: updating ? 1 : 0,
      failedSourceCount: 0,
      notCurrentSourceCount: 0,
      countedSourceCount: 0,
    },
    phraseConflicts: [],
    suggestions: [],
    keywords,
  });
}

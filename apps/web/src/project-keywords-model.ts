import {
  ApiErrorSchema,
  CreateProjectKeywordRequestSchema,
  CreateProjectKeywordResponseSchema,
  ProjectKeywordCatalogSchema,
  UpdateProjectKeywordRequestSchema,
  UpdateProjectKeywordResponseSchema,
  normalizeProjectKeywordPhrase,
  type ProjectKeyword,
  type ProjectKeywordCatalog,
  type ProjectRole,
} from "@research-video/contracts";
import { requestProjectSettings } from "./project-settings-request.ts";
import type { ResearchAuth } from "./research-library-data.ts";

export type KeywordShow = "all" | "on" | "off";
export type KeywordSort = "name" | "most" | "fewest";

export function canEditKeywords(
  role: ProjectRole | undefined,
  archived?: boolean,
) {
  return !archived && (role === "owner" || role === "administrator");
}

export function visibleKeywords(
  catalog: ProjectKeywordCatalog,
  find = "",
  show: KeywordShow = "all",
  sort: KeywordSort = "name",
) {
  const q = find.trim().toLocaleLowerCase("en-US");
  return catalog.keywords
    .filter(
      (k) =>
        (show === "all" || k.enabled === (show === "on")) &&
        (!q ||
          [k.label, k.description ?? "", ...k.aliases.map((a) => a.phrase)]
            .join(" ")
            .toLocaleLowerCase("en-US")
            .includes(q)),
    )
    .sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) ||
        (sort === "most"
          ? b.matchCount - a.matchCount
          : sort === "fewest"
            ? a.matchCount - b.matchCount
            : 0) ||
        a.label.localeCompare(b.label) ||
        a.id.localeCompare(b.id),
    );
}

export function otherPhraseOwner(
  catalog: ProjectKeywordCatalog,
  phrase: string,
  editingId?: string,
) {
  const normalized = normalizeProjectKeywordPhrase(phrase);
  return catalog.keywords.find(
    (k) =>
      k.id !== editingId &&
      k.aliases.some((a) => a.normalizedPhrase === normalized),
  );
}

export function quickKeyword(projectId: string, label: string, key: string) {
  const body = CreateProjectKeywordRequestSchema.safeParse({
    label,
    idempotencyKey: key,
  });
  if (!body.success) throw new Error("Enter a keyword of 1–120 characters.");
  return {
    projectId,
    path: "/keywords",
    method: "POST",
    body: body.data,
  } as const;
}

export function toggleKeyword(
  catalog: ProjectKeywordCatalog,
  keyword: ProjectKeyword,
  key: string,
) {
  const current = catalog.keywords.find((k) => k.id === keyword.id);
  if (
    keyword.projectId !== catalog.projectId ||
    !current ||
    current.version !== keyword.version ||
    current.enabled !== keyword.enabled
  )
    throw new Error("This keyword is no longer current.");
  return {
    projectId: catalog.projectId,
    path: "/keywords/" + encodeURIComponent(keyword.id),
    method: "PATCH",
    body: UpdateProjectKeywordRequestSchema.parse({
      enabled: !keyword.enabled,
      expectedKeywordVersion: keyword.version,
      expectedKeywordSetVersion: catalog.keywordSetVersion,
      idempotencyKey: key,
    }),
    keywordId: keyword.id,
  } as const;
}

export type KeywordCommand =
  ReturnType<typeof quickKeyword> | ReturnType<typeof toggleKeyword>;
export type KeywordScope = {
  projectId: string;
  selfUserId: string;
  auth: ResearchAuth;
  signal: AbortSignal;
  isCurrent: () => boolean;
  writable: () => boolean;
};

export class KeywordRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly retryable: boolean,
    message: string,
  ) {
    super(message);
  }
}

function keywordRequestError(status: number, payload: unknown) {
  const error = ApiErrorSchema.safeParse(payload).data?.error;
  const message =
    error?.code === "phrase_owned" || error?.code === "keyword_exists"
      ? "That phrase is already used by a project keyword, even if it is disabled."
      : error?.code === "stale_change"
        ? "This keyword changed in another session. Review the latest list before trying again."
        : (error?.message ?? "Could not reach project keywords.");
  return new KeywordRequestError(
    status,
    error?.code,
    error?.retryable ?? status >= 500,
    message,
  );
}

function scopedKeyword(k: ProjectKeyword, projectId: string) {
  return (
    k.projectId === projectId &&
    k.aliases.every((a) => a.projectId === projectId && a.keywordId === k.id)
  );
}

function ask(scope: KeywordScope, path: string, init: RequestInit) {
  return requestProjectSettings(
    scope.projectId,
    path,
    init,
    scope.auth,
    scope.signal,
    scope.isCurrent,
    keywordRequestError,
  );
}

export async function readKeywords(scope: KeywordScope) {
  const catalog = ProjectKeywordCatalogSchema.parse(
    await ask(scope, "/keywords", {}),
  );
  if (
    catalog.projectId !== scope.projectId ||
    (catalog.currentUserId && catalog.currentUserId !== scope.selfUserId) ||
    !catalog.keywords.every((k) => scopedKeyword(k, scope.projectId))
  )
    throw new Error("Could not verify the project keyword list.");
  return catalog;
}

export async function writeKeyword(
  scope: KeywordScope,
  command: KeywordCommand,
) {
  if (!scope.writable()) throw new Error("Only Producers can manage keywords.");
  if (scope.projectId !== command.projectId)
    throw new Error("Settings command belongs to another project.");
  const raw = await ask(scope, command.path, {
    method: command.method,
    body: JSON.stringify(command.body),
  });
  const result = (
    command.method === "POST"
      ? CreateProjectKeywordResponseSchema
      : UpdateProjectKeywordResponseSchema
  ).parse(raw);
  if (
    result.projectId !== scope.projectId ||
    !scopedKeyword(result.keyword, scope.projectId) ||
    (command.method === "PATCH" &&
      (result.keyword.id !== command.keywordId ||
        result.keyword.enabled !== command.body.enabled ||
        result.keyword.version !== command.body.expectedKeywordVersion + 1)) ||
    (command.method === "POST" &&
      (result.keyword.label !== command.body.label || !result.keyword.enabled))
  )
    throw new Error("Could not verify the saved keyword.");
  return result;
}

export function keywordCount(k: ProjectKeyword, updating: boolean) {
  if (!k.enabled) return "Not marked while disabled";
  if (updating)
    return k.matchCount ? k.matchCount + " · updating" : "Counting…";
  return k.matchCount
    ? `${k.matchCount} in ${k.sourceCount} ${k.sourceCount === 1 ? "source" : "sources"}`
    : "No matches";
}

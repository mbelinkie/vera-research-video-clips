import {
  ApiErrorSchema,
  CreateProjectKeywordRequestSchema,
  CreateProjectKeywordResponseSchema,
  ProjectKeywordCatalogSchema,
  ReviewProjectKeywordSuggestionRequestSchema,
  ReviewProjectKeywordSuggestionResponseSchema,
  UpdateProjectKeywordRequestSchema,
  UpdateProjectKeywordDetailsRequestSchema,
  UpdateProjectKeywordResponseSchema,
  normalizeProjectKeywordPhrase,
  type ProjectKeyword,
  type ProjectKeywordCatalog,
  type ProjectKeywordSuggestion,
  type ProjectRole,
} from "@research-video/contracts";
import { requestProjectSettings } from "./project-settings-request.ts";
import type { ResearchAuth } from "./research-library-data.ts";
import type { UnavailableReason } from "./browser-api.ts";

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
      (normalizeProjectKeywordPhrase(k.label) === normalized ||
        k.aliases.some((a) => a.normalizedPhrase === normalized)),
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

export type KeywordDraft = {
  original?: ProjectKeyword;
  label: string;
  description: string;
  aliases: {
    key: string;
    id?: string;
    version?: number;
    phrase: string;
    language: string;
    enabled: boolean;
    implicit?: boolean;
  }[];
};
export function keywordDraft(
  label: string,
  original?: ProjectKeyword,
): KeywordDraft {
  return {
    ...(original ? { original } : {}),
    label: original?.label ?? label,
    description: original?.description ?? "",
    aliases: (original?.aliases ?? []).map((a) => ({
      key: a.id,
      id: a.id,
      version: a.version,
      phrase: a.phrase,
      language: a.language,
      enabled: a.enabled,
      implicit:
        a.language === "mul" &&
        a.normalizedPhrase === normalizeProjectKeywordPhrase(original!.label),
    })),
  };
}
function assertPhraseFree(
  catalog: ProjectKeywordCatalog,
  phrase: string,
  keywordId?: string,
) {
  const owner = otherPhraseOwner(catalog, phrase, keywordId);
  if (owner)
    throw new Error(
      `“${phrase}” already matches under the keyword “${owner.label}”${owner.enabled ? ". A phrase can belong to only one keyword." : ", which is disabled. Restore that keyword or choose another phrase."}`,
    );
}
export function detailsKeyword(
  catalog: ProjectKeywordCatalog,
  draft: KeywordDraft,
  key: string,
) {
  const label = draft.label.trim();
  if (!label) throw new Error("Enter the keyword.");
  const aliases = draft.aliases.filter((a) => a.id || a.phrase.trim());
  const seen = new Set([normalizeProjectKeywordPhrase(label)]);
  const checkOwner = (phrase: string) =>
    assertPhraseFree(catalog, phrase, draft.original?.id);
  // Existing legacy collisions remain reserved but do not prevent unrelated edits.
  if (
    !draft.original ||
    normalizeProjectKeywordPhrase(draft.original.label) !==
      normalizeProjectKeywordPhrase(label)
  )
    checkOwner(label);
  for (const alias of aliases.filter((a) => !a.implicit)) {
    if (!alias.phrase.trim())
      throw new Error("A saved phrase can’t be empty. Disable it instead.");
    const old = draft.original?.aliases.find((a) => a.id === alias.id);
    if (
      !old ||
      old.normalizedPhrase !== normalizeProjectKeywordPhrase(alias.phrase)
    )
      checkOwner(alias.phrase);
  }
  for (const alias of aliases.filter((a) => !a.implicit)) {
    const normalized = normalizeProjectKeywordPhrase(alias.phrase);
    const old = draft.original?.aliases.find((a) => a.id === alias.id);
    if (seen.has(normalized) && old?.normalizedPhrase !== normalized)
      throw new Error(`“${alias.phrase}” is listed twice.`);
    seen.add(normalized);
  }
  if (!draft.original) {
    return {
      projectId: catalog.projectId,
      path: "/keywords",
      method: "POST",
      body: CreateProjectKeywordRequestSchema.parse({
        label,
        ...(draft.description.trim() ? { description: draft.description } : {}),
        aliases: aliases.map((a) => ({
          phrase: a.phrase,
          language: a.language,
        })),
        idempotencyKey: key,
      }),
    } as const;
  }
  if (draft.original.projectId !== catalog.projectId)
    throw new Error("This keyword belongs to another project.");
  return {
    projectId: catalog.projectId,
    path: "/keywords/" + encodeURIComponent(draft.original.id) + "/details",
    method: "PATCH",
    keywordId: draft.original.id,
    body: UpdateProjectKeywordDetailsRequestSchema.parse({
      label,
      description: draft.description.trim() || null,
      expectedKeywordVersion: draft.original.version,
      aliases: aliases.map((a) => ({
        phrase: a.phrase,
        language: a.language,
        enabled: a.enabled,
        ...(a.id ? { id: a.id, expectedAliasVersion: a.version } : {}),
      })),
      idempotencyKey: key,
    }),
  } as const;
}
export function keywordDraftChanged(draft: KeywordDraft) {
  const original = draft.original;
  if (!original) return true;
  return (
    draft.label.trim() !== original.label ||
    draft.description.trim() !== (original.description ?? "") ||
    draft.aliases.some((a) => {
      if (!a.id) return !!a.phrase.trim();
      const old = original.aliases.find((x) => x.id === a.id);
      return (
        !old ||
        a.phrase.trim() !== old.phrase ||
        a.language !== old.language ||
        a.enabled !== old.enabled
      );
    })
  );
}
export function sameKeywordDetails(a: ProjectKeyword, b: ProjectKeyword) {
  return (
    a.label === b.label &&
    a.enabled === b.enabled &&
    a.description === b.description &&
    a.aliases.length === b.aliases.length &&
    a.aliases.every((alias) =>
      b.aliases.some(
        (other) =>
          alias.id === other.id &&
          alias.version === other.version &&
          alias.phrase === other.phrase &&
          alias.enabled === other.enabled &&
          alias.language === other.language,
      ),
    )
  );
}
export const keywordLanguages = [
  ["mul", "Any language"],
  ["en", "English"],
  ["es", "Spanish"],
  ["fr", "French"],
  ["pt", "Portuguese"],
  ["de", "German"],
] as const;
export function keywordLanguageName(language: string) {
  return (
    keywordLanguages.find(([value]) => value === language)?.[1] ?? language
  );
}
export function hasKeywordCountLink(
  k: ProjectKeyword,
  catalog: ProjectKeywordCatalog,
) {
  return (
    k.enabled &&
    k.matchCount > 0 &&
    k.sourceCount > 0 &&
    !catalog.counts.updating &&
    !catalog.counts.failedSourceCount &&
    !catalog.counts.notCurrentSourceCount
  );
}
/** What Researchers suggested and nobody has answered, oldest first. */
export function pendingSuggestions(catalog: ProjectKeywordCatalog) {
  return catalog.suggestions
    .filter((s) => s.state === "pending")
    .sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
}
/** The keyword a suggestion adds, or adds a phrase to. */
export function suggestionKeywordLabel(
  catalog: ProjectKeywordCatalog,
  suggestion: ProjectKeywordSuggestion,
) {
  return (
    catalog.keywords.find((k) => k.id === suggestion.keywordId)?.label ??
    suggestion.proposedLabel ??
    suggestion.phrase
  );
}
export function reviewSuggestion(
  catalog: ProjectKeywordCatalog,
  suggestion: ProjectKeywordSuggestion,
  action: "approve" | "reject",
  key: string,
) {
  if (suggestion.projectId !== catalog.projectId)
    throw new Error("This suggestion belongs to another project.");
  if (action === "approve") {
    assertPhraseFree(catalog, suggestion.phrase, suggestion.keywordId);
    if (!suggestion.keywordId)
      assertPhraseFree(catalog, suggestion.proposedLabel!);
  }
  return {
    projectId: catalog.projectId,
    path:
      "/keyword-suggestions/" + encodeURIComponent(suggestion.id) + "/review",
    method: "POST",
    suggestionId: suggestion.id,
    body: ReviewProjectKeywordSuggestionRequestSchema.parse({
      action,
      expectedSuggestionVersion: suggestion.version,
      expectedKeywordSetVersion: catalog.keywordSetVersion,
      idempotencyKey: key,
    }),
  } as const;
}
export type KeywordReview = ReturnType<typeof reviewSuggestion>;
export type KeywordCommand =
  | ReturnType<typeof quickKeyword>
  | ReturnType<typeof toggleKeyword>
  | ReturnType<typeof detailsKeyword>;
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
  // A lost reply to a write is ambiguous, not evidence of an expired
  // sign-in. Keep this panel's exact pending command for explicit retry.
  // Reads and actual session expiry retain the existing account flow.
  const auth =
    init.method === "POST" || init.method === "PATCH"
      ? {
          ...scope.auth,
          onUnavailable: (reason?: UnavailableReason) => {
            if (reason !== "unavailable") scope.auth.onUnavailable?.(reason);
          },
        }
      : scope.auth;
  return requestProjectSettings(
    scope.projectId,
    path,
    init,
    auth,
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
        ("enabled" in command.body &&
          result.keyword.enabled !== command.body.enabled) ||
        ("label" in command.body &&
          result.keyword.label !== command.body.label) ||
        result.keyword.version !== command.body.expectedKeywordVersion + 1)) ||
    (command.method === "POST" &&
      (result.keyword.label !== command.body.label ||
        !result.keyword.enabled ||
        result.keyword.description !==
          (command.body.description || undefined) ||
        !(command.body.aliases ?? []).every((a) =>
          result.keyword.aliases.some(
            (saved) =>
              saved.enabled &&
              saved.language === a.language &&
              saved.phrase === a.phrase,
          ),
        ))) ||
    (command.method === "PATCH" &&
      "aliases" in command.body &&
      (result.keyword.description !== (command.body.description ?? undefined) ||
        !command.body.aliases.every((a) =>
          result.keyword.aliases.some(
            (saved) =>
              ("id" in a
                ? saved.id === a.id
                : saved.language === a.language && saved.phrase === a.phrase) &&
              // The old implicit mul row may be renamed in place by the server.
              ((saved.language === a.language &&
                saved.phrase === a.phrase &&
                saved.enabled === a.enabled) ||
                ("id" in a &&
                  a.language === "mul" &&
                  saved.language === "mul" &&
                  saved.phrase === command.body.label &&
                  saved.enabled)),
          ),
        )))
  )
    throw new Error("Could not verify the saved keyword.");
  return result;
}

const countsUpdating = " Match counts are updating.";

export async function writeReview(scope: KeywordScope, command: KeywordReview) {
  if (!scope.writable()) throw new Error("Only Producers can manage keywords.");
  if (scope.projectId !== command.projectId)
    throw new Error("Settings command belongs to another project.");
  const result = ReviewProjectKeywordSuggestionResponseSchema.parse(
    await ask(scope, command.path, {
      method: command.method,
      body: JSON.stringify(command.body),
    }),
  );
  const { suggestion, keyword } = result;
  if (
    result.projectId !== scope.projectId ||
    suggestion.projectId !== scope.projectId ||
    suggestion.id !== command.suggestionId ||
    suggestion.state !==
      (command.body.action === "approve" ? "approved" : "rejected") ||
    (keyword &&
      (!scopedKeyword(keyword, scope.projectId) ||
        keyword.id !== suggestion.keywordId))
  )
    throw new Error("Could not verify the reviewed suggestion.");
  return result;
}

export function reviewNotice(
  { suggestion, keyword }: Awaited<ReturnType<typeof writeReview>>,
  updating: boolean,
) {
  if (!keyword)
    return `Rejected “${suggestion.phrase}”. Keywords are unchanged.`;
  return (
    `Approved “${suggestion.phrase}”` +
    (normalizeProjectKeywordPhrase(keyword.label) ===
    suggestion.normalizedPhrase
      ? ""
      : ` for “${keyword.label}”`) +
    (keyword.enabled
      ? `.${updating ? countsUpdating : ""}`
      : ", which is disabled. Restore it to mark it in Research.")
  );
}

/** Why a review was refused, read against the list as it is now. */
export function reviewConflict(
  command: KeywordReview,
  latest: ProjectKeywordCatalog,
  message: string,
) {
  if (!pendingSuggestions(latest).some((s) => s.id === command.suggestionId))
    return "Someone else already answered this suggestion. This is the latest list.";
  if (latest.keywordSetVersion !== command.body.expectedKeywordSetVersion)
    return "The keyword list changed first. This is the latest list. Check the suggestion and try again.";
  return message;
}

/** `updating`: whether any source is still waiting to be counted. */
export function keywordSaveNotice(
  command: KeywordCommand,
  keyword: ProjectKeyword,
  updating = true,
) {
  if (command.method === "PATCH" && !("label" in command.body)) {
    return keyword.enabled
      ? `Restored “${keyword.label}”. Research marks it again${updating ? " once counts update" : ""}.`
      : `Disabled “${keyword.label}”. It stays in the list, and Research stops marking it.`;
  }
  const phraseCount =
    1 +
    keyword.aliases.filter(
      (a) =>
        a.enabled &&
        !(
          a.language === "mul" &&
          a.normalizedPhrase === normalizeProjectKeywordPhrase(keyword.label)
        ),
    ).length;
  return `${command.method === "POST" ? "Added" : "Saved"} “${keyword.label}”${phraseCount > 1 ? ` with ${phraseCount} phrases` : ""}.${updating ? countsUpdating : ""}`;
}

export function keywordCount(
  k: ProjectKeyword,
  updating: boolean,
  stale = false,
) {
  if (!k.enabled) return "Not marked while disabled";
  if (updating)
    return k.matchCount ? k.matchCount + " · updating" : "Counting…";
  if (stale)
    return k.matchCount ? `${k.matchCount} · not current` : "Count unavailable";
  return k.matchCount
    ? `${k.matchCount} in ${k.sourceCount} ${k.sourceCount === 1 ? "source" : "sources"}`
    : "No matches";
}

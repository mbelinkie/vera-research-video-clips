import type { ProjectKeyword } from "@research-video/contracts";

export class CatalogNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "not_found";
}
export class CatalogConflictError extends Error {
  readonly statusCode = 409;
  readonly code: string = "conflict";
}
export class CatalogStaleChangeError extends CatalogConflictError {
  override readonly code = "stale_change";
  constructor(
    message: string,
    readonly current: unknown,
  ) {
    super(message);
  }
}

export class CatalogPhraseOwnedError extends CatalogConflictError {
  override readonly code = "phrase_owned";
  constructor(
    readonly current: { phrase: string; keywordId: string; label: string },
  ) {
    super("That phrase is already owned by another project keyword.");
  }
}

export class CatalogKeywordExistsError extends CatalogConflictError {
  override readonly code = "keyword_exists";
  constructor(readonly current: ProjectKeyword) {
    super(
      "A project keyword with that normalized display label already exists.",
    );
  }
}

export class CatalogKeywordLimitError extends CatalogConflictError {
  override readonly code = "keyword_limit";
  constructor() {
    super("This project already has the maximum 200 keywords.");
  }
}

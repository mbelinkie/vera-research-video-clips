import type { SqlDatabase } from "@research-video/db-cloud";
import {
  LoggedExportAccessEndedCode,
  type ProjectKeyword,
} from "@research-video/contracts";

export class CatalogNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = "not_found";
}
/** Invitation refusal; only an unambiguous eligible stale match has separate retry guidance. */
export class CatalogMemberAccountUnavailableError extends Error {
  readonly statusCode = 404;
  readonly code = "member_account_unavailable";
  constructor(
    message = "No account is available to share with at this address.",
    readonly reason: "unavailable" | "stale-verification" = "unavailable",
  ) {
    super(message);
  }
}
export class CatalogConflictError extends Error {
  readonly statusCode = 409;
  readonly code: string = "conflict";
}
/** #306: do not disclose details of another project in the creator namespace. */
export class CatalogProjectNameTakenError extends CatalogConflictError {
  override readonly code = "project_name_taken";
  constructor(readonly creatorIsAsking: boolean) {
    super(
      creatorIsAsking
        ? "Name already used by one of your projects"
        : "That name can’t be used for this project",
    );
  }
}
/** #286: an archived project is read-only; a deleted one is gone for everyone.
 * The database guard raises the same refusal as SQLSTATE VP409. */
export class CatalogProjectArchivedError extends CatalogConflictError {
  override readonly code = "project_archived";
  constructor(
    message = "This project is archived or deleted and cannot be changed.",
  ) {
    super(message);
  }
}
/** #1020: this person can no longer report this export, because the project was
 * deleted or they left it. Unlike other conflicts, repeating it never helps. */
export class CatalogExportAccessEndedError extends CatalogConflictError {
  override readonly code = LoggedExportAccessEndedCode;
  constructor() {
    super("Access to this export's project has ended.");
  }
}
/** #286: this request gave way to other work and changed nothing. An earlier copy
 * of it may still be running, so a page may not say that nothing happened. */
export class CatalogProjectBusyError extends CatalogConflictError {
  override readonly code = "project_busy";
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

/** #1058: a script uses this Library item, so deleting it would leave a gap. */
export class CatalogItemInUseError extends CatalogConflictError {
  override readonly code = "library_item_in_use";
  constructor() {
    super("A script uses this item, so it can’t be deleted. Hide it instead.");
  }
}
/** #1058: nobody could say whether a script uses it. Never read as "unused". */
export class CatalogItemUseUnknownError extends Error {
  readonly statusCode = 503;
  readonly code = "library_item_use_unknown";
  constructor() {
    super(
      "VERA couldn’t check whether a script uses this item, so it wasn’t deleted.",
    );
  }
}
/** #1058: export history names its clip and is never deleted. */
export class CatalogItemExportedError extends CatalogConflictError {
  override readonly code = "library_item_exported";
  constructor() {
    super(
      "This clip has been exported, so its record is kept. Hide it instead.",
    );
  }
}

/** Called only inside an authorized write transaction after a failed CAS. */
export async function editorialConflict(
  tx: Pick<SqlDatabase, "query">,
  table: "library_sources" | "library_items" | "clip_candidates",
  projectId: string,
  id: string,
  fallback: string,
): Promise<CatalogConflictError> {
  const { rows } = await tx.query<{ display_name: string | null }>(
    `SELECT u.display_name FROM ${table} e
     LEFT JOIN users u ON u.id=e.editorial_actor_id AND e.editorial_version=e.version
     WHERE e.project_id=$1 AND e.id=$2`,
    [projectId, id],
  );
  const name = rows[0]?.display_name;
  return new CatalogConflictError(
    name ? `${fallback} Changed by ${name}; reload to see it.` : fallback,
  );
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

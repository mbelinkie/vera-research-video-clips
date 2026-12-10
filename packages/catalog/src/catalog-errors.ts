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

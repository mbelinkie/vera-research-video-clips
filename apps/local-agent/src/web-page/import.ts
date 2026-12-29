import {
  LibrarySourceSchema,
  type CreateSourceRequest,
  type ImportWebPageRequest,
} from "@research-video/contracts";
import {
  buildWebPageSource,
  createPublicPageReader,
  WebPageImportError,
} from "@research-video/providers/web-page-reader";
export {
  buildWebPageSource,
  createPublicPageReader,
  WebPageImportError,
} from "@research-video/providers/web-page-reader";

export function createWebPageImporter(
  catalogUrl: string,
  readPublicPage = createPublicPageReader(),
  catalogRequest = globalThis.fetch,
) {
  return async (
    projectId: string,
    authorization: string,
    input: ImportWebPageRequest,
  ) => {
    const sources = new URL(`/api/projects/${projectId}/sources`, catalogUrl);
    const request = async (
      method: "HEAD" | "POST",
      source?: CreateSourceRequest,
    ) => {
      const url =
        method === "HEAD" ? new URL("source-write-access", sources) : sources;
      const response = await catalogRequest(url, {
        method,
        headers: {
          authorization,
          ...(source && { "content-type": "application/json" }),
        },
        ...(source && { body: JSON.stringify(source) }),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if ([401, 403].includes(response.status))
        throw new WebPageImportError(
          response.status,
          "Project write access is required to import a page.",
        );
      if (response.status === 409)
        throw new WebPageImportError(
          409,
          "This request key is already in use. Use a new key for a different import.",
        );
      if (!response.ok)
        throw new WebPageImportError(
          502,
          "The Research catalog could not save the page. Try again.",
        );
      return response;
    };
    await request("HEAD");
    const source = await buildWebPageSource(input, readPublicPage);
    const response = await request("POST", source);
    const status = response.status;
    if (status !== 200 && status !== 201)
      throw new WebPageImportError(
        502,
        "The Research catalog returned an unexpected save status.",
      );
    return { source: LibrarySourceSchema.parse(await response.json()), status };
  };
}

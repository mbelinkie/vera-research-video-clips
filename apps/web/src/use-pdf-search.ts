import { useEffect, useMemo, useState } from "react";
import {
  collectPdfPages,
  currentPdfSearchResult,
  groupKeywordMatches,
  scanPdfMatches,
  withRecognizedPdfPages,
  type PdfTextItem,
  type PdfIndex,
  type PdfIndexProgress,
  type PdfKeyword,
  type PdfMatch,
  type PdfSearchIdentity,
  type PdfSearchMode,
  type PdfTextDocument,
} from "./pdf-search-index.ts";

type IndexState =
  | { state: "indexing"; progress: PdfIndexProgress }
  | { state: "ready"; index: PdfIndex }
  | { state: "error" };

type MatchState =
  | { state: "searching" }
  | { state: "ready"; matches: Map<string, PdfMatch[]> }
  | { state: "error" };

type Scoped<T> = {
  identity: PdfSearchIdentity;
  revision: string;
  value: T;
};

export type PdfKeywordCatalog =
  | { state: "loading" | "error" }
  | { state: "ready"; keywords: readonly PdfKeyword[] };

function useMatches(
  identity: PdfSearchIdentity | undefined,
  index: PdfIndex | undefined,
  revision: string | undefined,
  mode: PdfSearchMode,
): MatchState | undefined {
  const [result, setResult] = useState<
    (Scoped<MatchState> & { index: PdfIndex }) | undefined
  >();
  useEffect(() => {
    if (!identity || !index || revision === undefined) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const publish = (value: MatchState) => {
      if (!controller.signal.aborted)
        setResult({ identity, index, revision, value });
    };
    publish({ state: "searching" });
    // Let the typing/render commit finish first. A changed query never
    // restarts the document index or invalidates the independent keyword scan.
    const timer = setTimeout(
      () => {
        const wanted =
          mode === "keyword" ? (JSON.parse(revision) as PdfKeyword[]) : [];
        void scanPdfMatches(
          index,
          mode === "keyword"
            ? wanted.flatMap(({ phrases }) => phrases)
            : (JSON.parse(revision) as string[]),
          mode,
          controller.signal,
        ).then(
          (matches) =>
            publish({
              state: "ready",
              matches:
                mode === "keyword"
                  ? groupKeywordMatches(matches, wanted)
                  : matches,
            }),
          () => publish({ state: "error" }),
        );
      },
      mode === "find" ? 80 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [identity, index, revision, mode]);

  if (!identity || !index || revision === undefined) return undefined;
  return (
    (result?.index === index &&
      currentPdfSearchResult(result, identity, revision)) || {
      state: "searching",
    }
  );
}

/** Mount beside the live reader; no document is opened or owned by this hook.
 * Scope must change on access/source/version/digest changes, including retry
 * with a new proxy. The workspace already remounts on project/user/role change.
 */
export function usePdfSearch(
  pdf: PdfTextDocument | undefined,
  scope: string,
  query: string,
  catalog: PdfKeywordCatalog,
  skippedPages = "",
  recognized?: ReadonlyMap<number, readonly PdfTextItem[]>,
) {
  const identity = useMemo(
    () => (pdf ? { document: pdf, scope } : undefined),
    [pdf, scope, skippedPages],
  );
  const [result, setResult] = useState<Scoped<IndexState>>();
  useEffect(() => {
    if (!identity) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const publish = (value: IndexState) => {
      if (!controller.signal.aborted)
        setResult({ identity, revision: skippedPages, value });
    };
    publish({
      state: "indexing",
      progress: { completed: 0, total: identity.document.numPages },
    });
    // StrictMode can dispose the first effect before the worker is touched.
    const timer = setTimeout(() => {
      let lastProgress = performance.now();
      void collectPdfPages(
        identity.document,
        controller.signal,
        (progress) => {
          const now = performance.now();
          if (
            progress.completed === progress.total ||
            now - lastProgress >= 100
          ) {
            lastProgress = now;
            publish({ state: "indexing", progress });
          }
        },
        undefined,
        new Set(skippedPages.split(",").filter(Boolean).map(Number)),
      ).then(
        (index) => publish({ state: "ready", index }),
        () => publish({ state: "error" }),
      );
    }, 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [identity, skippedPages]);

  const native: IndexState | undefined = identity
    ? (currentPdfSearchResult(result, identity, skippedPages) ?? {
        state: "indexing",
        progress: { completed: 0, total: identity.document.numPages },
      })
    : undefined;
  const nativeIndex = native?.state === "ready" ? native.index : undefined;
  const index = useMemo(
    () =>
      nativeIndex && recognized
        ? withRecognizedPdfPages(nativeIndex, recognized)
        : nativeIndex,
    [nativeIndex, recognized],
  );
  const state: IndexState | undefined = index
    ? { state: "ready", index }
    : native;
  const find = useMatches(
    identity,
    index,
    query.trim() ? JSON.stringify([query]) : undefined,
    "find",
  );
  const keywords = useMatches(
    identity,
    index,
    catalog.state === "ready" ? JSON.stringify(catalog.keywords) : undefined,
    "keyword",
  );
  return { state, find, keywords, catalogState: catalog.state };
}

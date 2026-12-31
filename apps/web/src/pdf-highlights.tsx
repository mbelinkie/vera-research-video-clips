import type { PdfQuoteRequest } from "@research-video/contracts";

export type Highlight = Pick<
  PdfQuoteRequest["content"]["highlight"],
  "rectangles"
>;

export function PdfHighlights({
  highlight,
  className = "pdf-highlight",
}: {
  highlight: Highlight | undefined;
  className?: string;
}) {
  return highlight?.rectangles.map(({ x, y, width, height }, index) => (
    <span
      key={index}
      className={className}
      aria-hidden="true"
      style={{
        left: `${x * 100}%`,
        top: `${y * 100}%`,
        width: `${width * 100}%`,
        height: `${height * 100}%`,
      }}
    />
  ));
}

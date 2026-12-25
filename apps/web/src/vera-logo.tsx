import type { ReactNode } from "react";

import "./vera-logo.css";

/** The VERA logo (#848): a gold side for Research, a blue one for Authoring. */
export function VeraLogo({ size }: { size: number }) {
  return (
    <svg
      aria-hidden="true"
      className="vera-logo"
      width={size}
      height={size}
      viewBox="0 0 48 48"
    >
      <path fill="#c49b50" d="M4 8H15L27 40H16Z" />
      <path fill="#76a5dc" d="M33 8H44L32 40H29.5L25.25 28.67Z" />
    </svg>
  );
}

/** A page that is loading: the logo's two sides take turns beside the words. */
export function VeraLoading({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="vera-loading">
      <VeraLogo size={36} />
      {children}
    </p>
  );
}

/** How a typed quote's page is stored, shown and cited (#806). */

const SAYS_PAGE = /^(?:pages?|pgs?|pp?)(?:\.|\s|\d)/iu;
const BARE_PAGES = /^\d+(?:\s*[-–—,]\s*\d+)*$/u;

/** r14's `locStr` for a page: "p. 12", unless the person already said so. */
export function pageLocation(value: string): string {
  const page = value.trim();
  return !page || SAYS_PAGE.test(page) ? page : `p. ${page}`;
}

/**
 * A saved location as people read it. Quotes saved before #806 hold a page as
 * a bare number, because every other kind of location kept its word. Only the
 * reading changes: the record stays as saved, and anything that is not plainly
 * page numbers is shown exactly as it is.
 */
export function shownLocation(location: string | undefined) {
  const saved = location?.trim();
  return saved && BARE_PAGES.test(saved) ? `p. ${saved}` : location;
}

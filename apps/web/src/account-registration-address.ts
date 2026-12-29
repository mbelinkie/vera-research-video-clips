/** The mail link is only a presentation target, not an authorization grant. */
export function accountReviewInAddress(
  address: Pick<Location, "pathname" | "search">,
): string | undefined {
  if (address.pathname !== "/") return undefined;
  const params = new URLSearchParams(address.search);
  const values = params.getAll("account-review");
  if (
    values.length !== 1 ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(values[0]!)
  )
    return undefined;
  return values[0]!.toLowerCase();
}

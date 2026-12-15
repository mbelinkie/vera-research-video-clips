// IDs are UUID columns and digests are lowercase SHA-256 hex in the catalog.
// Validate each component before interpolation: validating the assembled key
// alone would not reject an ID containing an otherwise legal slash.
export function assetKeyId(id: string): string {
  if (
    id.length !== 36 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)
  )
    throw new Error("Invalid library asset ID.");
  return id.toLowerCase();
}

export function assetKeyDigest(sha256: string): string {
  if (sha256.length !== 64 || !/^[0-9a-f]{64}$/u.test(sha256))
    throw new Error("Invalid library asset digest.");
  return sha256;
}

/** A failed request retains its command identity until the user changes the payload. */
export type SaveIntent = { fingerprint: string; key: string };

export function saveIntent(
  previous: SaveIntent | undefined,
  payload: unknown,
  newKey: () => string = () => crypto.randomUUID(),
): SaveIntent {
  const fingerprint = JSON.stringify(payload);
  return previous?.fingerprint === fingerprint
    ? previous
    : { fingerprint, key: newKey() };
}

import type { ResearchRequest } from "./research-library-data.ts";

/** Keep an article's picture fetches within the reader's two-per-person limit. */
export function limitArticleImageRequests(
  request: ResearchRequest,
): ResearchRequest {
  const lanes = [Promise.resolve(), Promise.resolve()];
  let nextLane = 0;
  return (path, init, target) => {
    const lane = nextLane;
    nextLane = (nextLane + 1) % lanes.length;
    const result = lanes[lane]!.then(() => {
      init?.signal?.throwIfAborted();
      return request(path, init, target);
    });
    // A failed or cancelled picture must not stall later pictures in its lane.
    lanes[lane] = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

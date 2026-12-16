import { expect, it } from "vitest";
import { openLocalDatabase, runLocalMigrations } from "./index.ts";
import { LocalFileLocations } from "./local-file-locations.ts";

it("round-trips missing-path locators and isolates every composite key and revision", () => {
  const db = openLocalDatabase(":memory:");
  try {
    runLocalMigrations(db);
    const locations = new LocalFileLocations(db);
    const key = { userId: "user", projectId: "project", sourceId: "source" };
    // The repository persists locators, not filesystem availability.
    const initial = {
      root: "/synthetic/a",
      rootDevice: "1",
      rootInode: "11",
      filename: "a.png",
    };
    const moved = {
      root: "/synthetic/b",
      rootDevice: "2",
      rootInode: "22",
      filename: "b.png",
    };
    const otherKeys = [
      { ...key, userId: "other" },
      { ...key, projectId: "other" },
      { ...key, sourceId: "other" },
    ];
    const decoys = otherKeys.map((_, i) => ({
      root: `/synthetic/decoy-${i}`,
      rootDevice: String(10 + i),
      rootInode: String(20 + i),
      filename: `decoy-${i}.png`,
    }));

    expect(locations.get(key)).toBeUndefined();
    expect(locations.save(key, moved, 1)).toBe(false);
    expect(locations.get(key)).toBeUndefined();
    expect(locations.save(key, initial)).toBe(true);
    expect(locations.get(key)).toEqual({ ...initial, revision: 1 });
    expect(locations.save(key, moved)).toBe(false);
    expect(locations.get(key)).toEqual({ ...initial, revision: 1 });

    for (const [i, other] of otherKeys.entries()) {
      expect(locations.get(other)).toBeUndefined();
      expect(locations.save(other, moved, 1)).toBe(false);
      expect(locations.get(key)).toEqual({ ...initial, revision: 1 });
      expect(locations.save(other, decoys[i]!)).toBe(true);
      expect(locations.get(other)).toEqual({ ...decoys[i], revision: 1 });
    }

    expect(locations.save(key, moved, 1)).toBe(true);
    expect(locations.get(key)).toEqual({ ...moved, revision: 2 });
    expect(locations.save(key, initial, 1)).toBe(false);
    expect(locations.save(key, initial, 3)).toBe(false);
    expect(locations.get(key)).toEqual({ ...moved, revision: 2 });
    expect(locations.save(key, initial, 2)).toBe(true);
    expect(locations.get(key)).toEqual({ ...initial, revision: 3 });
    for (const [i, other] of otherKeys.entries()) {
      expect(locations.get(other)).toEqual({ ...decoys[i], revision: 1 });
    }

    // Simulate a missing database row; there is no product removal method.
    db.prepare(
      "DELETE FROM local_file_locations WHERE user_id=? AND project_id=? AND source_id=?",
    ).run(key.userId, key.projectId, key.sourceId);
    expect(locations.get(key)).toBeUndefined();
    expect(locations.save(key, moved, 3)).toBe(false);
    expect(locations.get(key)).toBeUndefined();
    for (const [i, other] of otherKeys.entries()) {
      expect(locations.get(other)).toEqual({ ...decoys[i], revision: 1 });
    }
  } finally {
    db.close();
  }
});

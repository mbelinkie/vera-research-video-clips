import type { DatabaseSync } from "node:sqlite";

export type FileLocation = {
  root: string;
  rootDevice: string;
  rootInode: string;
  filename: string;
};

type SourceKey = { userId: string; projectId: string; sourceId: string };

export class LocalFileLocations {
  constructor(private readonly db: DatabaseSync) {}

  get({ userId, projectId, sourceId }: SourceKey) {
    return this.db
      .prepare(
        `SELECT root, root_device AS rootDevice, root_inode AS rootInode, filename, revision
       FROM local_file_locations WHERE user_id=? AND project_id=? AND source_id=?`,
      )
      .get(userId, projectId, sourceId) as
      (FileLocation & { revision: number }) | undefined;
  }

  save(
    { userId, projectId, sourceId }: SourceKey,
    location: FileLocation,
    revision?: number,
  ) {
    const { root, rootDevice, rootInode, filename } = location;
    const result =
      revision === undefined
        ? this.db
            .prepare(
              `INSERT INTO local_file_locations (user_id,project_id,source_id,root,root_device,root_inode,filename)
           VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
            )
            .run(
              userId,
              projectId,
              sourceId,
              root,
              rootDevice,
              rootInode,
              filename,
            )
        : this.db
            .prepare(
              `UPDATE local_file_locations SET root=?,root_device=?,root_inode=?,filename=?,revision=revision+1
           WHERE user_id=? AND project_id=? AND source_id=? AND revision=?`,
            )
            .run(
              root,
              rootDevice,
              rootInode,
              filename,
              userId,
              projectId,
              sourceId,
              revision,
            );
    return Number(result.changes) === 1;
  }
}

# One-off local video display dimension repair (#246)

This explicit workstation command repairs old registered video display geometry
using the original file and the same probe as new registrations. It does not
register files, migrate SQLite, render or regenerate previews, export clips, or
upload original bytes. No automatic startup or scheduled execution is added.

Run only with authorization for the intended project and workstation. Use the
owner/administrator account that registered or relinked the originals. The
local locator database is opened read-only; the cloud catalog is authoritative.
Supply an existing migrated locator database, an exact cloud origin (HTTPS,
or HTTP on loopback for a disposable fixture), and absolute paths to compatible
FFmpeg and FFprobe executables. No project, database, service, or tool defaults
are inferred. Stop concurrent editing where practical; the server rejects stale
versions rather than overwriting them.

## Preview first

Set `RESEARCH_AUTHORIZATION` securely in the environment to the authorized
`Bearer …` value (do not put credentials in arguments, shell history, logs, or
this document). The following is a placeholder invocation, not a live command:

```sh
npm run backfill:local-video-dimensions -- \
  --project-id 00000000-0000-4000-8000-000000000001 \
  --locator-db /absolute/path/to/local.sqlite \
  --cloud-origin https://research.example.invalid \
  --ffmpeg /absolute/path/to/ffmpeg \
  --ffprobe /absolute/path/to/ffprobe
```

Dry run is the default: it authenticates, scans project videos including hidden
ones, verifies local originals, and reports proposed changes without publishing.
Only after reviewing the dry-run result and obtaining explicit maintenance
approval, repeat the same command with `--apply`. Rerun afterward to confirm
there are no further changes. Do not execute against actual workstation data
as part of development or fixture acceptance.

The JSON output reports mode, counts and source IDs with status only:
`would_update`, `updated`, `unchanged`, `skipped`, `relink_required`,
`conflict`, or `failed`. It does not print paths, credentials, source names,
or raw errors. Exit 0 means the scan completed without unresolved failures;
exit 1 means at least one row needs attention or an operational error interrupted
the run; exit 2 means configuration was invalid. A fatal error can occur after
some successful writes; rerunning is safe. Relink missing or replaced originals
through the normal workflow, resolve concurrent changes, and rerun. A zero
exit does not establish a globally atomic snapshot if edits occurred during
pagination.

Only stored source width/height and the version of a changed row are modified.
Existing derivative bytes are independent of that stored size; any distortion
already baked into a preview remains outside this command's scope.

# Synthetic media fixtures

`synthetic-4s.mp4` and `synthetic-32s.mp4` are generated locally from FFmpeg's
color and sine sources. They contain no third-party media or speech and are safe
for deterministic, redistributable tests. The longer fixture is paired with
repository-authored bilingual transcript text only to test immutable transcript
snapshots, subtitle policy, trimming, packaging, and cleanup; it is not evidence
of acoustic language detection or transcription accuracy.

The generated media and the authored fixture text are dedicated to the public
domain under CC0-1.0. `synthetic-32s.fixture.json` records the committed long
fixture's digest, expected media properties, exact gate bounds, and paired
transcript fixture.

Regenerate it with:

```bash
npm run fixture:media
```

Regeneration can vary encoded bytes across FFmpeg versions. After an intentional
regeneration, inspect the media with FFprobe and update the committed SHA-256 in
`synthetic-32s.fixture.json` in the same reviewed change.

## Full-length local ProRes playback (#193)

Generate the same 40-second, 640×360, 10 fps ProRes/PCM MOV used by the
local-agent integration suite. The moving test pattern includes a running
timestamp, and the file has no timecode track. Do not check in the generated
media.

```bash
fixture_dir="$(mktemp -d)"
node --experimental-strip-types tests/fixtures/media/long-prores.ts "$fixture_dir/vera193-prores.mov"
```

Use the configured FFmpeg/FFprobe via `FFMPEG_PATH` and `FFPROBE_PATH` if needed.
The generator prints the probed stream types, dimensions and duration and
refuses to overwrite an existing file.

On a Mac with Chrome and the repository's installed test dependencies, run:

```bash
VERA_REAL_LOCAL_VIDEO_DECODER=1 npx vitest run --maxWorkers=1 apps/local-agent/src/local-files.test.ts -t 'decodes real pictures from a verified 31-second converted stream'
```

This optional check uses the registered synthetic original, the actual
local-agent converted route response, FFprobe, and Chrome's real video frame
callbacks. It is skipped by default and on non-Mac platforms. It buffers the
response in the test harness; it does not prove Electron protocol streaming,
saved-range controls, or native audio. Retain the decoded-frame evidence and
test exit status.

For native acceptance, build and launch the exact Research desktop candidate
using the isolated test environment described in
`LOCAL_STARTUP_AND_TESTING.md`. Register the generated MOV using the native
picker. Observe actual moving picture and audio, the converted label and
local request, and full-length playback beyond 30 seconds. Save a 31–34 second
range and play it from both Sources and Library: record the request offset,
decoded frame progress, relative clock and actual pause at Out. Record
startup/seek latency, tool versions and candidate SHA. Move the disposable
original, check relink required and preview-only playback, then relink the
identical file and verify the saved range still works. Verify a separate test
member only sees the short shared preview; confirm no full media uploads.
Check a directly playable original as a control. Delete only the generated
fixture and disposable test data after the run. If native conversion or actual
picture is not observed, the acceptance remains pending.

# Research #214 — Bounded reference audio

[Issue](https://github.com/mbelinkie/vera-research-video-clips/issues/214)

A selected local audio original may exceed the 50 MiB upload limit. Registration
and local Speech transcription use fresh, verified seekable descriptors; the
original never becomes an upload or a whole-file JavaScript buffer. Preserve
original SHA-256 and byte size, local locator privacy, project authorization,
post-decode identity verification and final verification before publication.

Keep the existing forced audio demuxers, real-video refusal (attached pictures
allowed), 30-minute duration cap, bounded PCM, 256 whole-source peaks and distinct
15-second 8 kHz mono WAV preview. Public upload and URL limits are unchanged.
Unsupported media fails safely; replaced originals require relinking. Speech
must bind to the verified original hash, not its PCM or preview derivative.
Cancellation stops the decoder before releasing its descriptor.

Verification: synthetic large WAV registration and viewer playback, seekable
M4A, attached picture versus video, tiny identical preview, duration guard,
legacy buffer decoding, Speech provenance and rewrite/cancellation regression,
format/typecheck and full gate. No schema, auth, pilot or UI changes.

## Verification evidence and delivery

- Base: `8abcd67c17506c2dac3a3102e5bd238c5c4c184c`. The original
  size guard returns 413 for a 57,600,044-byte identity (isolated guard
  reproduction; not a full pre-fix agent run).
- Registration implementation: `a80abb749f0d08bc3060bd96e928f88d7c2eafe6`;
  managed phase 1 preflight and focused receipt passed.
- Speech implementation: `44ac2cb4b920a75dae75d1e820c6f665df56a5ad`;
  managed phase 2 receipt recorded 8 passing files, 42 passing tests,
  full format check and typecheck, including provider, local agent, cloud
  audio import/media, identity, and Whisper adapter tests.
- Final phase adds a native-selection regression for a video disguised as
  audio and an excessive decoder-output regression. The opt-in
  `scripts/verify-research-214-mutations.mjs` checks byte-cap regression,
  original hash, descriptor post-check, final Speech identity, real-video
  refusal, distinct preview, preview size, decoder output, duration and
  both transcript hash guards. It requires a clean disposable Linux
  checkout, checks intended assertion failures and restores each edit
  before rerunning the same test.
- Managed final attempt at `a4d7edcfb9e8ae53fc806970d3e4462329c780f4`
  passed format, typecheck and all 44 tests across eight focused files.
  Seven mutant/restored pairs passed; the eighth (decoder output cap)
  failed its intended test with a duration error instead of the required
  output-limit error, but the campaign matcher missed Vitest's truncated
  diagnostic (`30 minut…`). The recovery fixes only that matcher, retaining
  the exact intended assertion and requiring a restored green rerun.
  The remaining mutation pairs and aggregate gate did not run.
- The final exact-SHA focused suites, mutation campaign, standard preflight
  and unchanged `npm run check` require the shared managed validation
  slot. Final receipts are pending Conductor execution; previous phase
  receipts do not establish a final gate pass. No live GUI, real Whisper
  model, pilot, or production operations are required or performed.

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

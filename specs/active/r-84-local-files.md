# Research #84 — Files by reference

[Issue and prep brief](https://github.com/mbelinkie/vera-research-video-clips/issues/84)

Research's **File from this Mac** opens the desktop picker. The local agent
inspects the selected file and registers a Library source with its content
SHA-256, size and measured metadata. Shared storage gets a thumbnail for an
image, a poster and short preview for video, or the existing audio waveform and
short preview. The project API is the registration boundary for a future editor
entry point. Timeline's import screen, kept image copies and URL audio retain
their own scope.

The agent publishes visual derivatives to `POST /api/projects/:projectId/local-files`
and audio derivatives through the existing `POST /api/projects/:projectId/audio/from-file`.
Both return the regular Library source. Registration is scoped to the project
and writer, and replaying the same content recovers the same source ID.
The agent and pilot host use FFmpeg and FFprobe with seekable descriptor
input. [FFmpeg descriptor protocol](https://ffmpeg.org/ffmpeg-protocols.html#fd)

The desktop bridge passes the selection directly to the session-protected local
agent. The agent stores the selected directory and relative filename in its
private SQLite catalog. It verifies the opened file and root before reading and
checks the full content before use. A missing or replaced file prompts Relink.
Only matching bytes restore the locator. Library IDs, trims and Topics survive
the move. The trusted local `original` route resolves the same verified file
for playback and workstation build consumers. It returns a Relink error when
the file is unavailable on that Mac.

Project readers can view verified shared derivatives. A project writer is
required for registration, relinking or transcript publication. Local video
plays from the verified original on the workstation. A writer can log clip
bounds, with Topics and notes, and use cue timings from configured local Whisper.
Manual in/out remains available when transcription is unavailable.

Use synthetic media for focused FFmpeg, cloud catalog, local agent and web
tests, plus formatting and type checks. Use GitHub's required checks as the
full gate.

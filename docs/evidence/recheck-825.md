# Three saved clip faults: #825, #826, #827

**Result:** all three are fixed, each with a test that failed first. In the
running app every check passed on the Web and on the Desktop page, at 1280×800
and 1024×768 (24 of 24).

- **Commits:** #825 `f2340be`, #826 `b35dec2`, #827 `c7ca9e0`. This record and its pictures
  come after them and change no app code.
- **Base:** `claude/794-video-source-recheck` at `dbca9ccc`, with `main` at
  `567923c8` merged in.
- **Data:** synthetic, on this machine only. YouTube is a stand-in player.
  Desktop is its real page in Chromium over a stand-in for Electron.
- **Rerun:** `npm run build:web && node scripts/capture-saved-clip-faults.mjs`.
  Pictures go to `out/saved-clip-faults`.

| What a person can do now                                                                                         | Before                                                                                                                                        | After                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #825: Open source on a YouTube clip goes to its In and Out, with its words. The Web did not; Desktop already did | [Web 1280](r-825-video-web-1280-before.png), [Web 1024](r-825-video-web-1024-before.png), [Desktop 1024](r-825-video-desktop-1024-before.png) | [Web 1280](r-825-video-web-1280-after.png), [Web 1024](r-825-video-web-1024-after.png), [Desktop 1024](r-825-video-desktop-1024-after.png)                                                                       |
| #825: Open source on a local video's clip opens with its range chosen, not the whole file                        | [Web 1280](r-825-local-web-1280-before.png), [Desktop 1024](r-825-local-desktop-1024-before.png)                                              | [Web 1280](r-825-local-web-1280-after.png), [Desktop 1024](r-825-local-desktop-1024-after.png)                                                                                                                   |
| #826: After Log clip, View in Library opens that clip                                                            | [Web 1280](r-826-logged-web-1280-before.png), [Desktop 1024](r-826-logged-desktop-1024-before.png)                                            | [Web 1280](r-826-logged-web-1280-after.png) and [where it goes](r-826-library-web-1280-after.png), [Desktop 1024](r-826-logged-desktop-1024-after.png) and [where it goes](r-826-library-desktop-1024-after.png) |
| #827: The source says why Play saved range is off                                                                | [Web 1280](r-827-source-web-1280-before.png), [Desktop 1024](r-827-source-desktop-1024-before.png)                                            | [Web 1280](r-827-source-web-1280-after.png), [Desktop 1024](r-827-source-desktop-1024-after.png)                                                                                                                 |
| #827: Library says it too                                                                                        | [Web 1280](r-827-library-web-1280-before.png), [Desktop 1024](r-827-library-desktop-1024-before.png)                                          | [Web 1280](r-827-library-web-1280-after.png), [Desktop 1024](r-827-library-desktop-1024-after.png)                                                                                                               |

## Not proven

- The packaged Mac app, a real original on a Mac, and real YouTube playback.
- "Relink the original to play it." was seen only in the browser tests: the
  stand-in Desktop page has no local files.
- Independent visual acceptance. The session that wrote the fixes looked at the
  pictures.

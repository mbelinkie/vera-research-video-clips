# Unified VERA desktop fixture (#736)

This is an **unsigned, local Intel macOS acceptance fixture**, not a release or
an installer. Use fresh disposable Research and Authoring checkouts at recorded
clean commits, locked dependencies and Node 24.19. Do not use a working checkout
containing credentials, personal files, a configured pilot or production data.
Do not install or replace any app.

Build both hosted renderers using their normal build commands (Authoring's
shared host must have its built next renderer), then in the Research checkout:

```sh
npm run build:web
env -u PUBLIC_API_ORIGIN -u COGNITO_DOMAIN -u COGNITO_CLIENT_ID \
  -u LOCAL_MODEL_CATALOG_TRUST_ROOTS_JSON -u ARGOS_SIDECAR_PATH \
  npm run desktop:package:x64
export VERA_AUTHORING_CHECKOUT=/absolute/disposable/authoring-checkout
export VERA_FIXTURE_JOURNAL_SECOND_ROOT=/absolute/disposable/second-device-directory
npm run desktop:fixture
```

The second journal root must be on a different filesystem device from the
generated primary root. Use a disposable second volume on the Mac; Linux
shared-host tests retain their existing /dev/shm requirement. PostgreSQL 16
server tools are required. Do not use an existing database. The test harness
creates separate random loopback ports, synthetic identity/project and pinned
picture, a throwaway PostgreSQL cluster, private generated launcher and
stand-in launchd; it uses the built Research renderer rather than the HTTP-only
test's placeholder. The wrapper opens only the exact package executable
`out/VERA-darwin-x64/VERA.app/Contents/MacOS/research-video-clips` using a
generated private Electron profile. It passes only the synthetic owner origin,
home and minimal process environment; no launcher credential is printed.
The wrapper does not call the fixture's HTTP sign-in shortcut. Quit VERA to
stop the fixture, or use Ctrl-C; app launch has a ten-minute timeout. The
fixture's teardown stops its own jobs/cluster and removes generated primary
and second journal directories, including the profile. Confirm cleanup after
an interrupted run; never remove unrelated paths or terminate other jobs.

The display name and icon are VERA. The ICNS is rasterized from the approved
`design/logo/vera-icon.svg` (PNG-backed 16–1024 pixel entries); the executable,
bundle ID and callback scheme are unchanged. Packaged native startup without
owner configuration retains the old `Research Video Clips` user-data path;
explicit owner startup uses a separate profile. Use a separate generated
`--user-data-dir` for native regression; never open the installed profile in
acceptance. The owner configuration is runtime-only and not embedded. Verify
actual Info.plist, architecture, icon and native Keychain/session compatibility
on Mac; configuration tests alone are not packaged acceptance.

Record exact SHAs, package/fixture receipts, one-window Home/Research/Authoring
and identity/project evidence, real navigation denials and separate native
media/worker/auth regression in phase 4. Click one `https:` link, such as Open
in YouTube: it must open in the system browser while VERA stays on its page. Owner-hosted native operations remain
unaccepted: the owner session has no native bridge. Do not weaken that boundary.

Help impact: the existing Research help page inventory does not mention the
desktop package name or a Research-to-Authoring mode switch. No user-facing
help page text is changed; the final PR should state this explicitly.

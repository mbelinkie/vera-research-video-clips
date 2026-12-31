# Video source and logging a clip: whole-screen recheck (#794)

## December 28 recheck

Every row was run again on main `7d4c235edb34f02ac60717f66140553323cd47a2`,
built app, synthetic data, headless Chromium on Linux. **298 of 298 passed**
with `npm run build:web && node scripts/capture-video-recheck.mjs --all`:

| Part                                                                           | Lanes                                                                 | Rows       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------- |
| The screen, selected words, the clip form and a local video, at all five sizes | Web and Desktop page, Producer and Viewer                             | 104 of 104 |
| Every control, saved, reloaded and reopened from Library                       | Web Producer, Editor and Researcher; Desktop page Producer and Editor | 120 of 120 |
| Transcript pending, loading and unavailable                                    | Web and Desktop page, Producer and Viewer                             | 44 of 44   |
| Local video: play, log, reload, reopen at the exact range                      | Web and Desktop page, Producer                                        | 16 of 16   |
| What a Viewer can and cannot do                                                | Web and Desktop page                                                  | 14 of 14   |

After review, a Viewer's local video was run again with main `5bba4d95` merged
in. The earlier check only waited for the preview. It now presses Play on the
player, and the clock went from 0.0 s to 1.0 s on Web and 1.1 s on the Desktop
page. [Playing](794/viewer-local-playing.jpg). All 86 Viewer rows passed.

No row recorded as FAIL below still fails: #825, #826, #827 and Escape on Why
this? are fixed on main. The builder looked at the full-window pictures again.
[The clip form at each size, Producer and Viewer](794/clip-form-sizes.jpg).

### Against the ticket

| Criterion                                                         | Result                                                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Every inventory row has a result                                  | Yes: the nine rows under "Video source and new clip" in `composition-review.md`                                                |
| Changes were saved, reloaded and seen again                       | Yes: the Why note, clips with and without speech, a local clip, comments                                                       |
| Keyboard, focus return, Escape and scrolling in menus and dialogs | Yes: Why this?, search, word selection, Comments; the wheel at all five sizes                                                  |
| Each defect has an owner                                          | Yes. What is left is look only: the white Context box, larger type under New clip and the local form's white outline, all #771 |
| `pendingIssue` names an open ticket                               | Yes: `source-video` and `capture-tools` stay with #794, which stays open for the Mac                                           |

### Left, in the real Mac app

"Desktop page" above is the Desktop page in Chromium with a stand-in for the
native side, and YouTube was a stand-in player. None of these has a result yet:

1. Open a YouTube source. Play, pause, and drag the seek bar. Then hold Right
   Arrow on the seek bar for three seconds: the time must keep up and not jump back.
2. Select a sentence, press Preview (it stops at Out), then press C. Quit VERA,
   open it again, open the clip from Library and press Open source. In, Out and
   the words must be the same.
3. Add a local video by reference that is longer than the 15-second shared
   preview. Log a clip past 0:15 and press Play saved range: it must play from
   the original.
4. Move that video to another folder. Reopen the source, use the button that
   finds the file again, and play the same clip.
5. Add a video with speech and no captions. Transcript pending must turn into
   the words without reopening the source.
6. At the narrowest window the app allows, scroll the clip form with a trackpad
   to Log clip and Comments.

## December 27 recheck

The app was built from `0b811c2779d0d5e5c897c1d85beb7db487ed6c40` with
synthetic catalog data. The transcript matrix used headless Chromium
151.0.7922.34. The saved-clip recheck used 151.0.7922.34, and the local playback walkthrough used Chrome
159.0.8154.112. The builder reviewed the full-window captures, including the
scrolled positions needed to read the saved-range explanation and use the
narrow transcript.

Opened a video with queued captions and no active transcript version. Each
window showed **Transcript pending** and its explanation. After the Producer
released the fixture transcript, the open workspace found one match for
“instruments” and played from 22.6 seconds. The URL and document time origin
stayed the same. All five sizes passed in each lane.

| Renderer and role | 1280×800 | 1024×768 | 1600×900 | 760×768 | 760×768 at 125% | Full-window captures                        |
| ----------------- | -------- | -------- | -------- | ------- | --------------- | ------------------------------------------- |
| Web Producer      | PASS     | PASS     | PASS     | PASS    | PASS            | [Windows](794/pending-web-producer.jpg)     |
| Web Viewer        | PASS     | PASS     | PASS     | PASS    | PASS            | [Windows](794/pending-web-viewer.jpg)       |
| Desktop Producer  | PASS     | PASS     | PASS     | PASS    | PASS            | [Windows](794/pending-desktop-producer.jpg) |
| Desktop Viewer    | PASS     | PASS     | PASS     | PASS    | PASS            | [Windows](794/pending-desktop-viewer.jpg)   |

The pending message wrapped beside the player at 760×768 with 125% zoom.
The search controls were visible after release, and scrolling brought the
matched word into view for playback. The Web Producer comparison also passed
for **Transcript loading** and **Transcript unavailable** at 1280×800.

| Previously failing row                         | Renderer, role and window                                                      | Action, expectation and observed result                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #825 YouTube Open source restores saved range  | Web and Desktop Producer, 1280×800 and 1024×768                                | PASS. Open source from Library restored the selection and both bounds, 0:14.0–0:17.0. [Windows](794/saved-range.jpg)                                                                                                                                                                                                                                                                                                     |
| #825 Playable local clip reopened after reload | Web and Desktop Producer, 1280×800                                             | PASS. Logged 4525–7975 ms, reloaded, selected Shelter shade in Library and used Open source. The form restored 4.525 and 7.975. Play saved range started the shared video at 4.525 s, advanced, and paused at exactly 7.975 s. Web [Library](794/local-web-library.jpg), [stopped player](794/local-web-stopped.jpg). Desktop [Library](794/local-desktop-library.jpg), [stopped player](794/local-desktop-stopped.jpg). |
| #826 View in Library after logging             | Web and Desktop Producer, 1280×800 and 1024×768                                | PASS. After Log clip the button was visible and opened the exact saved item. [Windows](794/view-in-library.jpg)                                                                                                                                                                                                                                                                                                          |
| #827 Clip extends past the shared preview      | Web and Desktop Producer, 1280×800 and 1024×768                                | PASS. The 20–26 second clip saved, and the source and Library explained why Play saved range was disabled with the 15-second preview. At Desktop 1024×768 the reason wraps. The capture checks each rendered line for clipping and coverage. [Windows](794/past-preview.jpg)                                                                                                                                             |
| Why this? Escape after save                    | Web Producer, Editor and Researcher, and Desktop Producer and Editor, 1280×800 | PASS. Saved the note, pressed Escape, checked that the popover closed and focus returned to Why this?, then reloaded and saw the saved note. [Web Researcher](794/web-researcher-why.png), [Desktop Editor](794/desktop-editor-why.png)                                                                                                                                                                                  |

```sh
npm run build:web
node scripts/capture-video-recheck.mjs states --all
node scripts/capture-video-recheck.mjs video- --all
node scripts/capture-video-recheck.mjs local- --all
node scripts/capture-saved-clip-faults.mjs
node --test scripts/capture-visibility.test.mjs
```

The visibility test rejects an explanation with two missing lines, one with
only the bottom of its last line clipped, and one with the start of a line
covered. The hit test requires the explanation or one of its descendants.

The transcript CI step attaches its failure pictures and report. Local output
is under `out/video-recheck` and `out/saved-clip-faults`. The existing #267
handoff covers the old panels still visible below the current workspace.
Real YouTube, native Electron, the packaged Mac app and independent visual
acceptance remain open.

### Video walkthrough by role

The same synthetic video walkthrough ran at 1280×800 on Web as Producer,
Editor and Researcher, and in the Desktop renderer as Producer and Editor.
It used Chromium 151.0.7922.34 and the app built from
`f8a984c916a7a0bc4ca823296b7165a9473afe10` after merging `origin/main`.

`node scripts/capture-video-recheck.mjs video- --all` passed 120 of 120 rows,
24 in each lane. The [capture report](794/video-role-report.json) records the
individual outcomes for all five lanes. The two role runs added for this
recheck are detailed below.

| Capture row                                       | Web Researcher | Desktop Editor | Observed in both                                                                                                                                           |
| ------------------------------------------------- | -------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ← Sources, focus returns to the row               | PASS           | PASS           | Focus returned to Cooling cities in Sources. Enter reopened the video.                                                                                     |
| Why this?: show, Escape, Cancel                   | PASS           | PASS           | The note opened, Escape closed it and returned focus, and Cancel discarded the edit.                                                                       |
| Why this?: edit, save, reload                     | PASS           | PASS           | The saved note survived reload. Escape after Save closed the note and returned focus.                                                                      |
| Search, Next, Previous, Enter, no match, Escape   | PASS           | PASS           | Canopy showed three matches. Next, Previous and Enter changed the match. Zebra showed no match, and Escape focused the transcript.                         |
| Keyword chips step through every mention          | PASS           | PASS           | Canopy advanced from 1/3 through 3/3 and wrapped to 1/3 with focus on the chip.                                                                            |
| Click a word: it plays from there                 | PASS           | PASS           | Clicking “instruments” began playback at 0:22.                                                                                                             |
| Play, Pause, and seek by key and by pointer       | PASS           | PASS           | Home sought to 0:00, Right Arrow sought to 0:05, and clicking the midpoint sought to about 7:11. The clock advanced on Play and held on Pause.             |
| Mute and volume                                   | PASS           | PASS           | The stand-in reported mute and a volume setting of 30.                                                                                                     |
| Moments: jump, cue, Start clip here               | PASS           | PASS           | The jump focused Moments. Cue moved to 1:43.0, and Start clip here set In to 1:43.0 with Out blank.                                                        |
| Select words with the mouse                       | PASS           | PASS           | Dragging across the passage opened the clip form with the selected words. Escape cleared it.                                                               |
| Select words with the keyboard, Escape clears     | PASS           | PASS           | Shift+Right created a range of 2:10.4–2:11.9. Escape cleared it and focused the transcript.                                                                |
| In and Out, steppers, typed times, a bad time     | PASS           | PASS           | The steppers moved both bounds. An invalid Out showed an alert and disabled Log clip. Entering 1:52.5 cleared the alert.                                   |
| Preview plays In to Out and stops                 | PASS           | PASS           | Preview started at the typed In and stopped at 1:52.5 after the stand-in was advanced near Out.                                                            |
| Speech status: each option asks for what it needs | PASS           | PASS           | Speech, No speech (attest), and Transcript unavailable each asked for a description and kept Log clip off. Attaching verified words for Speech enabled it. |
| Log a clip with no speech, reload                 | PASS           | PASS           | Logged “Trucks, wide shot” at 1:45.0–1:55.0. The description and range were still present after reload.                                                    |
| Copy with citation                                | PASS           | PASS           | The clipboard held the selected passage, its timestamps and the fixture source citation.                                                                   |
| Topics, Context, Log clip                         | PASS           | PASS           | Log clip added a saved row at 2:07.0–2:10.8. The saved item retained both topics and the context.                                                          |
| Logged clip: plays its range, stops at Out        | PASS           | PASS           | The saved card started playback at 2:07.0. Clicking it again paused playback and kept focus on the card. The row checks the card's play and pause actions. |
| C logs the clip from the transcript               | PASS           | PASS           | Pressing C with a keyboard selection added a saved row.                                                                                                    |
| After logging, View in Library is offered         | PASS           | PASS           | View in Library appeared after logging.                                                                                                                    |
| Comments: post, Escape, reload                    | PASS           | PASS           | The reply appeared after posting. Escape closed the dialog and restored focus. The dialog reopened after reload.                                           |
| Reload, reopen from Library: the exact range      | PASS           | PASS           | The stored range was 127000–130800 ms. Library showed 2:07.0–2:10.8 after reload and played from near 127 seconds.                                         |
| Library's Open source goes to the clip's range    | PASS           | PASS           | Open source restored the selected words and both bounds.                                                                                                   |
| No page errors                                    | PASS           | PASS           | Neither walkthrough recorded an uncaught page error.                                                                                                       |

The full-window pictures show the match count, selected words, the Speech
status and its required description, the logged clip and Library action, the
open Comments dialog, and the restored range. The form pictures include the
scrolled position for the lower controls. [Web Researcher](794/web-researcher-walkthrough.jpg),
[Desktop Editor](794/desktop-editor-walkthrough.jpg).

## Original recheck

**Result:** a clip can be logged from a YouTube video and from a local video, on
the Web and on the Desktop page. After a reload Library has it with its exact
range. Four faults were fixed here, each with a test that failed first. Three
more have tickets, and one is already fixed on the #805 branch. `source-video`
and `capture-tools` stay `pending` in `composition.json`: the session that wrote
the fixes looked at the pictures, so an independent reviewer still has to.

- **App commit:** `38a0c8f6219b435cc6d3e2926dc26038341cbfef`. Later commits change only the recheck script, this
  record and its pictures.
- **Base:** `claude/694-takeover` at `a309ff33` (PR #799) with `main` merged in,
  for the whole-window check from #789.
- **Data:** synthetic, on this machine only. No paid calls, real research,
  deployment or native Resolve.
- **Rerun:** `npm run build:web && node scripts/capture-video-recheck.mjs --all`.
  Pictures and `report.json` go to `out/video-recheck`. Add a name such as
  `video-web` to run one part.
- **Web** is the built hosted app with the real cloud API. **Desktop** is its
  real page in Chromium over a stand-in for Electron, with no local agent.
- **YouTube** is a stand-in player that keeps time and shows no picture.
- **Roles:** Producer, Editor (Web) and Viewer.
- **Sizes looked at:** 1280×800, 1024×768, 1600×900, 760×768, and 760×768 at
  125% zoom.

## Fixed here

| Fault                                                                                   | Seen at                                 | Before and after                                                           | Test in `research-catalog.spec.ts`                                    |
| --------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| The player covered both match buttons, a keyword and the ends of the transcript's lines | Web and Desktop, 760×768 with 125% zoom | [before](r-794-narrow-before.png), [after](r-794-narrow-after.png)         | "#794 nothing in the transcript column is under the player" (3 sizes) |
| A Viewer could not read why In and Out are off: the reason ran past the window's edge   | Web and Desktop, 1280×800               | [before](r-794-viewer-in-before.png), [after](r-794-viewer-in-after.png)   | "#794 a Viewer can read why In and Out are off"                       |
| Why this? hid its own message, such as why a Viewer cannot edit it                      | Web and Desktop, 1280×800               | [before](r-794-viewer-why-before.png), [after](r-794-viewer-why-after.png) | "#794 a Viewer can read why the Why note cannot be edited"            |
| "Logged to…", "Copied" and "Read-only" touched the panel's edge                         | Web and Desktop, all sizes              | [before](r-794-logged-before.png), [after](r-794-logged-after.png)         | "#794 what New clip says lines up with the rest of the panel"         |

#792's check for covered controls found the first one. #789's version does not
look for that, so it passed this screen. It was run from its own branch and is
not brought in here.

## Tickets

| Ticket | Fault                                                                                                                                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| #825   | On the Web, Library's Open source ignores the clip's range. A local video's clip does the same on both                                               |
| #826   | After logging a clip there is no View in Library                                                                                                     |
| #827   | Local video: Play saved range is off with no reason for a clip past the shared preview                                                               |
| #795   | Escape does not close Why this? after a save. Fixed in `ea72e862` on `claude/805-source-screen-faults`; with that change applied here the row passed |

## Results

1280×800, on the Web as Producer and Editor and on Desktop as Producer, unless
the row says otherwise.

| Row                                             | What was done and seen                                                                                                       | Result                                  |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Screen at all five sizes, Producer and Viewer   | Open video, words selected, the clip form, a local video and its form. Never wider than the window                           | PASS after the fix above                |
| ← Sources                                       | Focus returned to the video's row                                                                                            | PASS                                    |
| Why this?: show, Cancel, Escape                 | Cancel kept nothing. Escape returned focus                                                                                   | PASS                                    |
| Why this?: edit, save                           | Saved, reloaded and seen again                                                                                               | PASS, except FAIL (#795) for Escape     |
| Search, Next, Previous, Enter, no match, Escape | 3 matches stepped both ways. Escape went to the transcript                                                                   | PASS                                    |
| Keyword chips                                   | Canopy stepped through 3 of 3 and back to the first                                                                          | PASS                                    |
| Select words by mouse and by keyboard           | In and Out followed the words. Escape cleared them                                                                           | PASS                                    |
| Transcript loading and unavailable              | Each says so. A clip can still be marked with no transcript (Web, Producer)                                                  | PASS                                    |
| Transcript pending                              | Queued captions appeared in the open source and supported search and seek. [Evidence](#transcript-pending-recheck)           | PASS (Web, Producer, 1280×800 viewport) |
| Play, Pause, Seek                               | By key and by pointer                                                                                                        | PASS                                    |
| Mute, Volume                                    | The player received both                                                                                                     | PASS                                    |
| Moments: jump, cue, Start clip here             | Cued to 1:43.0, paused. In was set and Out was empty                                                                         | PASS                                    |
| In, Out, steppers, typed times, Clear           | "banana" was refused with a reason, and Log clip went off                                                                    | PASS                                    |
| Preview                                         | Played from In and stopped at Out, 1:52.5                                                                                    | PASS                                    |
| Speech status, each option                      | Each option asks for a description before Log clip turns on. Speech with its transcript attached needs none                  | PASS                                    |
| Log a clip with no speech                       | Saved, reloaded and listed with its description and range                                                                    | PASS                                    |
| Topics, Context, Log clip                       | Both were stored with the clip. C logged one from the keyboard                                                               | PASS                                    |
| Copy with citation                              | The clipboard was read back: words, range, title and a link that starts at In                                                | PASS                                    |
| Logged clip: play its range                     | Started at In, and stopped when pressed again                                                                                | PASS                                    |
| View in Library                                 | Not offered                                                                                                                  | FAIL #826                               |
| Comments                                        | Posted, Escape returned focus, reloaded and seen again                                                                       | PASS                                    |
| **Reload, then open the clip from Library**     | Logged 2:07.0 – 2:10.8. Stored 127000–130800 ms. [Library](r-794-library.png) showed 2:07.0 – 2:10.8 and played from there   | PASS                                    |
| Open source from that clip, Desktop             | [Same In, Out and words](r-794-desktop-opened-from-library.png)                                                              | PASS                                    |
| Open source from that clip, Web                 | [Opened at 0:00 with no range](r-794-web-opened-from-library.png)                                                            | FAIL #825                               |
| Local video: play, select words                 | Real video. In and Out followed the words, and it moved to In (Producer, both)                                               | PASS                                    |
| Local video: Out before In                      | Refused with a reason                                                                                                        | PASS                                    |
| **Local video: log, reload, open from Library** | Stored exactly 4525–7975 ms. The source lists 0:04.525–0:07.975 and stopped at 7.975 s. Library rounds to 0:04.5 – 0:08.0    | PASS                                    |
| Local video: Open source from that clip         | Opened at the whole file                                                                                                     | FAIL #825                               |
| Local video: a clip past the preview            | Logged. Play saved range is off with [no reason](r-794-local-past-preview.png)                                               | FAIL #827                               |
| Viewer: every write control                     | In, Out, Start clip here, Log clip and the Why note's Edit are off. No local form. The server answered 403 (Web and Desktop) | PASS                                    |
| Viewer: read                                    | Can select and copy words and play a logged clip                                                                             | PASS                                    |
| Desktop: the mouse wheel                        | Reaches Comments, and the local video's form, at all five sizes. This answers the question #793 left                         | PASS                                    |

### Transcript pending recheck

Web, Producer, 1280×800. Captured from clean commit
`9f0474fe5f43f178ffa19c186912476d329c93df` with Chrome for Testing
159.0.8154.112.

- Opened Cooling cities with a queued local transcription and no active
  version in the synthetic catalog. The workspace showed **Transcript pending**
  and said captions would appear when ready. [Pending window](r-794-transcript-pending.png)
- In the comparison checks, holding the publication HTTP request showed
  **Transcript loading**. Opening the city council video with no publication
  or queued work showed **Transcript unavailable**.
- Released the fixture's generated English transcript through catalog
  finalization. The open workspace picked it up automatically. Searching for
  “instruments” returned one match, and clicking the word started the stand-in
  player at 22.6 seconds. The page URL and document time origin stayed the
  same. [Search and playback window](r-794-transcript-pending-ready.png)

All six checks passed after `npm run build:web` and
`node scripts/capture-video-recheck.mjs states --all`. The local capture used
`VERA_VIDEO_RECHECK_CHROMIUM=/usr/bin/google-chrome`. This row covers the
synthetic Web fixture. Packaged Desktop, real transcription and independent
visual acceptance remain open.

## Seen and left to its owner

- **#771 (look):** the Context box is white in the dark panel. "Log to…" and the
  fields under New clip are larger than the rest. The description box says "No
  speech" even when Speech is chosen. The local video screen shows its poster
  and its player one above the other, and its form has a white outline.
- **#267:** the old transcript and player panel under the source on the Web.

## Not proven

- The packaged Mac app, a local original, relinking and transcribing on the Mac.
- Real YouTube playback. In the Desktop stand-in, seek keys pressed faster than
  the player answered lost steps. Real YouTube also answers with a delay, so
  hold down an arrow key on Desktop once to check.
- Control behavior at sizes other than 1280×800, beyond the pictures, the wheel
  and the covered-control check.
- Independent visual acceptance.

# Research r14 design acceptance and implementation handoff

Matthew approved this exact revision on November 20, 2026, writing “I approve Research r14 for #75!” This supersedes the prior mock for implementation planning. Research #14 remains the historical approval. Research #15 owns implementation planning and still has its other prerequisites. [Producer re-review #75](https://github.com/mbelinkie/vera-research-video-clips/issues/75) · [Historical approval #14](https://github.com/mbelinkie/vera-research-video-clips/issues/14) · [Implementation planning #15](https://github.com/mbelinkie/vera-research-video-clips/issues/15)

## Exact design and export

Use **VERA Research r14 - Final review.dc.html**, which embeds **Research App r14.dc.html** and **Capture Frame r13.dc.html**. The saved review contains the walkthrough, affected states, fixture boundaries, and R18 decisions. [Approved Claude Design revision](https://claude.ai/design/p/011eee38-8b6b-48aa-a154-d6c0060d4f23?file=VERA+Research+r14+-+Final+review.dc.html)

The Producer saved the original Claude Design project ZIP. The retained **VERA Research r14 Review.zip** in the Producer’s Downloads is a 3.3 MB copy of the Research subset. It preserves the approved files byte for byte and includes the three fixture images, `support.js`, the linked Research pilots with their component dependencies, a README with launch instructions, and `SHA256SUMS.txt`. The original project archive also contains adjacent design work. To run the subset, extract it, serve the folder with a loopback HTTP server, and open the review entry in Chrome. The original runtime loads pinned dependencies from unpkg.com.

| File                                          | SHA-256                                                            |
| --------------------------------------------- | ------------------------------------------------------------------ |
| `VERA Research r14 Review.zip`                | `94b129b41ff290473d127d1c80c6488faf3ce19093e6cb9c946d6ad29367f2ad` |
| Original `VERA design feedback (6).zip`       | `4448ffc009ccfcb5c076b23fd0cf8e25123ba59fa0e8d30fead3eebe542e766f` |
| `VERA Research r14 - Final review.dc.html`    | `e5d0da032f3ac2abe35144a5fb2a396fb0e40bcb84fa6141d12238d939361ca6` |
| `Research App r14.dc.html`                    | `410307abbb23d53e49cb16f76a87e1e3ed9da170539efa8a01436de2636ef7e8` |
| `Capture Frame r13.dc.html`                   | `e1f0a32671b2086358736cc95179109bcd1501da502c504c5fed384a485da8ab` |
| `support.js`                                  | `8fe7df74405f3c55f49b7249c74ea1397e65d07dea2b1bd3b4a489bec2e28cbe` |
| `assets/synthetic-poster-council-hearing.png` | `284a9d938fce6fb03503e8ad923f8ddf03123c6eadf0befcb673d540b3c38be9` |
| `assets/synthetic-frame-rc0152.png`           | `d6f9e9d91ffc36e7b57bc86fbcd446844451581b37833d95bb105f1ed7097431` |
| `assets/research-thermal-fairmount-july.png`  | `1bf5edc27f986f9c58eb73347019dfe308c6871af1f4419fd1ca4d4aaa6a3021` |

## Committed copies and Pages Spotlight r5

The files above are committed byte for byte under `docs/design/claude-design/r14/`, together with the two Pages Spotlight r5 files below, which reuse the same `Capture Frame r13.dc.html`, `support.js` and assets. The r5 hashes come from the Research r5 manifest in the issue-61 final handoff (`exports/issue-61-final-handoff/exports/issue-61-research-r5/MANIFEST.md` in the design archive). The Producer accepted r5 on December 3, 2026. [Acceptance on #61](https://github.com/mbelinkie/vera-script-to-timeline/issues/61#issuecomment-7383877849)

| File                                        | SHA-256                                                            |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `Pages Spotlight Research App r5.dc.html`   | `654185a4bd8acc7d4f3710f6349fff06e33d7ac5ce3f3f2e7cac83c8c81d2ab7` |
| `Pages Spotlight Page workspace r5.dc.html` | `eaf15546b73d32872741f744318de6b4c950146fc62be7f5ea352ae3add78d8c` |

## VERA shell r2 (TL1104)

`TL1104 VERA shell r2.dc.html` and its `support.js` (the same bytes as r14's) are committed byte for byte under `docs/design/claude-design/tl1104-r2/`, copied from the approved handoff ZIP `docs/prototypes/issue-1104/tl1104-shell-r2-approved.zip` (`exports/TL1104-ticket/source/`). They govern header row 1 in both modes, Research row 2 (Sources | Library), the account menu and the dark panels (RS-DF-10, #253). The hashes are the ones vera-script-to-timeline locks for the same design. The Producer approved r2 on December 7, 2026. [Approval on TL#1104](https://github.com/mbelinkie/vera-script-to-timeline/issues/1104#issuecomment-7488878094)

| File                           | SHA-256                                                            |
| ------------------------------ | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2.dc.html` | `acab0fe7ff376aef95acee92cca81bb705c920b84225a05295afed3f7c77fb11` |

## Web Library export (#566)

On December 21, 2026, the Producer approved the seven-state Web Library export proposal shown at commit `13588273220140dfc8ea114cb1cba2ccfb79de2b` ([approval](https://github.com/mbelinkie/vera-research-video-clips/issues/566#issuecomment-7917635454)). Its authority is limited to the Web Library detail platform-actions export region. The original r14 files and Capture Frame remain unchanged. The approved wide and compact screenshots are retained under `docs/design/review/566/`.

| File                                                 | SHA-256                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| `Research App r14 - 566 web export proposal.dc.html` | `35dca3f6c1f2b794e532b0a74337263a2adbb8a44ab9493a347366c2b7aea8f5` |

The design-fidelity gate (`design/fidelity/README.md`) checks every committed file against these tables: a changed byte, or a file missing from a table, fails `npm test`.

### Research #631 — sign-in copy-only revision (2026-12-21)

[Producer decision](https://github.com/mbelinkie/vera-research-video-clips/issues/631#issuecomment-7917635859): neutral generic refusal without naming Amazon, and qualified outage copy without a data-retention promise. The revision changes exactly these two strings in the original r2 HTML; the original file and support runtime remain byte-for-byte locked. Only the failed and unavailable Research page states use this revision; other states retain r2 authority. Region acceptance remains pending until measured.

| File                                               | SHA-256                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 631 copy.dc.html` | `712e9cd7bf4097e0132f463859308a1a4308404a7f284b1a1a2f0fda1ac82711` |

### Research #632 — whole invite row in the Members pane (2026-12-22)

[Producer decision](https://github.com/mbelinkie/vera-research-video-clips/issues/632#issuecomment-7977861479): correct the approved design so the whole invite row fits, as the app already shows it. The revision adds one property to the invite block of the original r2 HTML, `grid-template-columns:minmax(0,1fr)`; the original stays byte-for-byte locked. Only the first-invite, no-account, self-demote and leave views use it. The Producer [signed off the corrected picture](https://github.com/mbelinkie/vera-research-video-clips/issues/632#issuecomment-7998136632) on 2026-12-23, keeping the app's wording.

| File                                                     | SHA-256                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 632 invite row.dc.html` | `73d390f48687779b1b52609730829b21f892afbfbfe096dca32664f4d6952125` |

### Research #802 — 12-hour time on "VERA is unavailable" (2026-12-22)

[Recorded instruction](https://github.com/mbelinkie/vera-research-video-clips/issues/802#issuecomment-7978234816): show 12-hour time with am/pm. The revision changes exactly the two status times in the #631 file ("10:24" and "10:25" become "10:24 am" and "10:25 am"); both earlier files remain byte-for-byte locked. Only the unavailable page uses it.

| File                                               | SHA-256                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 802 time.dc.html` | `b51edc7a6a239ca5e2d0cb7d1c83f0f2686b9429ef27368b284581e85d336548` |

### Research #848 — VERA logo and two-color mode switch (2026-12-25)

[Producer decision](https://github.com/mbelinkie/vera-research-video-clips/issues/848): mark A in gold (Research) and blue (Authoring). The revision starts from the #802 file and changes five places, each pinned by a test: the header badge becomes the logo, the sign-in badge becomes the logo with the full name, and the mode switch takes its own colors (one new function, used by its two sides). Every earlier file remains byte-for-byte locked. It governs header row 1, the VERA home link and the four sign-in pages.

| File                                               | SHA-256                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 848 logo.dc.html` | `c0c4b4e772e6b74c21444682a4be4f43069b71bb7a4b8f2ea5bb289aa8999556` |

### Research #1170 — Your settings in the account menu (2026-12-29)

[Producer approval of Your settings, as recorded on the ticket](https://github.com/mbelinkie/vera-research-video-clips/issues/1170#issuecomment-8172024987). The approval names the content of Your settings; the build lead decided that it covers the menu entry that opens it. The revision starts from the #848 file and changes two places, each pinned by a test: the account menu gains the approved r7 "Your settings" row, and the script gives that row its two values. The r7 row's second line is left out because it names this computer and paid services, which the website's Your settings doesn't have. The Producer has not looked at this file separately. Every earlier file remains byte-for-byte locked. It governs only `research.frame.account-menu`.

| Size     | Before                                                       | After                                                            |
| -------- | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| 1280×800 | ![Sign out only](screenshots/issue-1170/before-1280x800.png) | ![With Your settings](screenshots/issue-1170/after-1280x800.png) |
| 1024×768 | ![Sign out only](screenshots/issue-1170/before-1024x768.png) | ![With Your settings](screenshots/issue-1170/after-1024x768.png) |

| File                                                        | SHA-256                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 1170 account menu.dc.html` | `a5c72165c871136b85b17045ecd9047e8a7eae8283d656778aee74bb7d53aa56` |

### Research #516 — First sign-in without an inviter (2026-12-29)

[The decision to keep the app as it is](https://github.com/mbelinkie/vera-research-video-clips/issues/516#issuecomment-8091765386). VERA does not know who invited a new person or to which project, so the page where they give their name has a general welcome, and Sign out beside Continue. Claude decided this while the Producer was away, and on December 29 the Producer asked for it to be recorded. The revision starts from the #848 file and changes only that page: the logo in place of the badge, its four sentences, and Continue with the account menu's own Sign out row beside it. "No project yet" is not compared with this file. The Producer has not looked at it separately.

| Size     | Before                                                                 | After                                                                     |
| -------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 1280×800 | ![An inviter and a project](screenshots/issue-516/before-1280x800.png) | ![General welcome and Sign out](screenshots/issue-516/after-1280x800.png) |
| 1024×768 | ![An inviter and a project](screenshots/issue-516/before-1024x768.png) | ![General welcome and Sign out](screenshots/issue-516/after-1024x768.png) |

| File                                                        | SHA-256                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1104 VERA shell r2 - Research 516 first sign-in.dc.html` | `5ac021f76c6950c550711ce4aa758721e450a0de60549ed1ee4cbaa00a615c5d` |

## Shared Project settings r7 (TL1106)

The Producer [approved r7 on December 8, 2026](https://github.com/mbelinkie/vera-script-to-timeline/issues/1106#issuecomment-7525151271). The files below are copied byte for byte from Timeline PR #1993 revision `0670d5e4`, approved ZIP SHA-256 `0349c9b469360cad750cc9d407b2300fbf2f1c6b37ff41e7906c52606bfb2e9b`. Only the pending Research Project settings region changes authority; the existing r2 header, account and other locks remain unchanged. The repo package contains the approved gray presenter placeholder and the same `support.js` already hash-listed above.

| File                                 | SHA-256                                                            |
| ------------------------------------ | ------------------------------------------------------------------ |
| `TL1106 Project settings r7.dc.html` | `9c50c46e43009b595298a0ea1a6d27dd52e04f9d8d290582e19cc7253f9a116c` |
| `assets/tl1106-presenter.png`        | `06901170b449000b119648e1f77f5949e69e8a95420b5f510ca71071409b2bd4` |

### Research #980 — Archive and Delete leave Project settings (2026-12-25)

[Producer-approved r7 rules](https://github.com/mbelinkie/vera-script-to-timeline/blob/a3e3ae5e7d53230d2e4cb69ce0c63dd00329dce8/docs/prototypes/issue-2000/r7-approved/rules.md): Archive and Delete are only on the projects list, and that mockup's own Project settings list General as "Name, description, rights". The revision changes exactly those words in the file above (it was "Name, description, rights, archive"); the original stays byte-for-byte locked beside it. The Producer has not looked at this file separately.

| File                                                    | SHA-256                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------ |
| `TL1106 Project settings r7 - Research 980 nav.dc.html` | `1ffce7f05fcd80d8b038f0fe166a1c35fe161c174cd8772968bac28d4c0aeb94` |

## PDF sources r3 (RS248) and Import r3 (TL1258)

The Producer [approved PDF sources r3 on December 8, 2026](https://github.com/mbelinkie/vera-research-video-clips/issues/248#issuecomment-7540496413). The file below is copied byte for byte from `exports/RS248-r3/source/` in the approved ZIP, `docs/prototypes/issue-248/rs248-pdf-sources-r3-approved.zip`, SHA-256 `5617501ffd86d023a487da376f1f1fc0dd5b26f309ea077c29a1bb3ce19f1a19`. It uses the same `support.js` listed above.

The Producer [approved Import r3 the same day](https://github.com/mbelinkie/vera-script-to-timeline/issues/1258#issuecomment-7540729384). Its HTML was already here for the arrivals strip.

Both are entered so that nothing approved is missing from the design check. No region is compared with either yet.

| File                                           | SHA-256                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `RS248 PDF sources r3.dc.html`                 | `2c1f221df5ac9403d0634806155c43ff1a8f0ce02d049023be71868bbf8e2367` |
| `TL1258 Import from other projects r3.dc.html` | `9826d4587bbfe3b75a57da6f7e2c0dbfe45e5925452a8f4413c4c837fc0220b6` |

## Approved workflow and downstream scope

- **Sources and Library** are the two top-level tabs. A source opens its capture view inside Sources. The whole row opens the source with a pointer, while its title is the keyboard target and row actions stay independent. Keep the shared text-size control, stable excerpt-first rows, wide docked Library detail, compact full-width detail, and focus restoration. Update the three-tab language in the #81 implementation brief when refining that issue. Carry Sources and Library Topic filters into #81. [Research UI #81](https://github.com/mbelinkie/vera-research-video-clips/issues/81)
- **Manual quotes** bind to the existing article when extraction fails. Show saved excerpts on the source and focus the newest quote after Save. Save and add another focuses an empty quote field with the same source. Typed Add supports Article and Book with a first quote, incomplete citations, and optional person and role separate from the byline. Attribution can be added after logging. Carry citation editing and the broader existing/offline-source cases through #80 and #81. [Typed quotes #80](https://github.com/mbelinkie/vera-research-video-clips/issues/80)
- **Video and extension intake** keep one optional editable Why added note and separate timestamped Moments. Logged clips sit above Moments. A moment seeks and pauses, Start clip here sets In, and a logged clip plays its range. The earlier extension-comment fixtures and the simulated pop-up were removed. Extension implementation evidence is tracked independently. [Research #101](https://github.com/mbelinkie/vera-research-video-clips/issues/101) · [Merged extension PR #103](https://github.com/mbelinkie/vera-research-video-clips/pull/103)
- **Library playback and export** show an image in still detail with hover and keyboard preview. Clips play their saved ranges in detail and use a frame from that range when available. Sources use the video poster. Keep the unavailable state and saved citation. Desktop Export starts collapsed and opens destination and preset controls with an explicit Start export. Limited Web offers Open in Desktop for the selected item. Carry real playback, media availability, frame extraction, export, handoff, and accessibility verification through #15 and the relevant media implementation issues. [Research #15](https://github.com/mbelinkie/vera-research-video-clips/issues/15) · [Local media #84](https://github.com/mbelinkie/vera-research-video-clips/issues/84)
- **Hiding and comments** preserve the r14 defaults. Hide Source keeps the source’s Library items. Library Hide is project-wide, reversible, and prevents new Authoring uses while preserving existing placements. Show hidden can restore items. All returns to the default view. Delete requires confirmation and offers Hide if the item is in a script. Hidden entries stay visible on their source. Carry a visible Hidden label there as an implementation follow-up. Unread comments have a gold indicator and text, and the mock marks them read when leaving detail. Keep both the Authoring picker rule and the existing-placement rule in the cross-product implementation handoff. [Research #15](https://github.com/mbelinkie/vera-research-video-clips/issues/15) · [Timeline Research workflows #60](https://github.com/mbelinkie/vera-script-to-timeline/issues/60)
- **Other states** retain the role cards and current rights/transcript gates. P-A and P-B remain proposals. Keep audio ranges under #83, local and missing media under #84, and PDF support under #85. The inbound REQUEST design remains separate under #17. [Audio #83](https://github.com/mbelinkie/vera-research-video-clips/issues/83) · [Local media #84](https://github.com/mbelinkie/vera-research-video-clips/issues/84) · [PDF #85](https://github.com/mbelinkie/vera-research-video-clips/issues/85) · [Inbound REQUEST #17](https://github.com/mbelinkie/vera-research-video-clips/issues/17)

## Verification and limits

Claude exercised the Desktop fixtures at 1280 and compact 150% and recorded the results in the review. The independent Chrome review exercised limited Web as well, including two saves on the same paywalled source, the whole-row hit target, hide and reveal, search focus, compact Moments cue, still detail, and the simulated Council range ending at Out. The local ZIP was checked for integrity and opened in Chrome. Both frames rendered, the quote drawer received focus, and the Council frame and poster loaded in limited-Web detail.

The mock demonstrates interaction and layout. Production media playback and export, persistence, permissions, cross-product hiding and handoff, and screen-reader verification belong to implementation acceptance.

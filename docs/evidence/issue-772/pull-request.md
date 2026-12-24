Closes #772. Replaces #880 (Zodex's draft, left as it is); this branch carries its commits.

When a sign-in expires, the open project stays on screen behind the small amber notice. The same person gets their place and everything typed back. Anyone else gets their own Projects.

> **One thing needs the Producer before the `signin-session-expired` lock:** the notice matches the approved box exactly (560 × 230 at both sizes), but four lines of text differ because the approved words are about an Authoring script. See "Question" below.

## Before and after

**1280 × 800, before (main)**
![Before, 1280](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/772-before-1280.png)
**1280 × 800, after**
![After, 1280](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/772-after-1280.png)
**1024 × 768, before (main)**
![Before, 1024](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/772-before-1024.png)
**1024 × 768, after**
![After, 1024](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/772-after-1024.png)

**The notice: approved, then built** (1280 × 800; 1024 × 768 measures the same)
![Approved notice](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/notice-approved-1280x800.png)
![Built notice](https://raw.githubusercontent.com/mbelinkie/vera-research-video-clips/512acc4a7c84371e3ce9c4831d372c54a9537f61/docs/evidence/issue-772/notice-app-1280x800.png)

## The red test

"protected 401 recovery: failed session read" was right and **the product was wrong**. Zodex's branch had removed a guard, so a refused recheck told people with no project open that their session had ended instead of "VERA is unavailable". The guard is back, except while a project waits behind its notice. The test is unchanged.

## Criteria and tests

All in `tests/e2e/browser-auth.spec.ts`, against a real server with a synthetic sign-in provider.

| Criterion | Test |
| --- | --- |
| Notice over the open project | "RS-772 fresh sign-in, no-draft Library renewal…"; size measured by the design gate |
| Same place, nothing typed lost | Same test (Library, Add source); "RS-772 a different person…" (invitation address in Project settings); "RS-DF-22 rebuilt Capture Frame…" (clip range, context, topics) |
| A different person never sees the earlier project | "RS-772 a different person finds nothing…"; "RS-DF-22 … refuses different account" |
| Already signed out: ordinary sign-in page | First part of "RS-772 fresh sign-in…" |
| Region measured as the notice, matches, locked | Measured as the notice. **Not locked**, see "Question" |

**The different-person test** checks the page, title, address, history state, localStorage, sessionStorage, IndexedDB, caches, readable cookies and every request, before and after a reload. It also takes a heap snapshot and searches it for the project name and typed text, after first proving the search finds them while they are still held. It turned up these, all fixed here:

- After merging `main`, the address still named the project (`/p/<id>/research`), and so did the sign-in return link.
- The tab's saved reload place kept the earlier person's ids.
- React held on to the last focused field, and through it the whole old page.
- Coming back to the tab could show the old project for a moment before the server answered. It now stays covered until then.

**Results on this commit:** the full signed-in suite has 93 passed, 0 failed and 12 skipped (none skipped by this branch); web unit tests 1,456 of 1,456; the #825 saved-clip tests that cross an expired session pass; the whole-window composition check passes. Gate and script tests (176 of 176) last ran one commit earlier, before the final change to the backdrop.

## Also changed

- Merged `main` (30-day sign-in, sign-in limits, one sign-in for both modes) and resolved four conflicts.
- Drafts in Project settings (invitation address) and New project are now kept too.
- The backdrop is redrawn from what was visible, without screen-reader-only text. Fields appear empty, so typed text is not shown behind the notice.
- The named browser check for session expiry now requires four tests, up from three.

## Question for the Producer

**Is this wording right for Research?** The gate needs your recorded approval for any difference. I recommend yes; the region can then be locked with those lines as a named exception.

| Approved (Authoring) | Built (Research) | Why |
| --- | --- | --- |
| …kept in this **browser**… | …kept in this **tab**… | Closing the tab loses them |
| Row 4 · "The tide gauge…" | Source address, Source reason | Names what was typed, without showing it |
| Sign in again as **jonah@harborlights.org** | Sign in again as **Jonah Lee** | Research's session has no email address |
| VERA **saves** them only after… edit this **script** | VERA **brings** them **back** only after… edit this **project** | Nothing is saved automatically |

"After a long time away" is kept as approved, though a session can also end for other reasons.

## Decided while you were away

| Decision | To undo |
| --- | --- |
| "Sign in again" opens a new tab; the first tab picks up where it was when you return. Drafts live in that tab's memory only, so navigating it would lose them. | Use `location.assign` in the notice's `onSignIn`; typed text is then lost |
| Drafts are never written to browser storage, so closing or reloading the tab loses them. | Needs a new storage design |
| The project is covered as soon as "Sign in again" is pressed, or the tab is hidden. | Remove `covered` and the `flushSync` in `hosted-main.tsx` |

## Not proven

- The lock, and Producer and independent review.
- A real sign-in provider or a real 30-day expiry; both are simulated.
- Chosen files are not kept, only typed text. Neither is a manager's unsaved planned-downtime message.
- The red performance budget belongs to #881.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013NZfcuZ68VShvAZPEoaSzs

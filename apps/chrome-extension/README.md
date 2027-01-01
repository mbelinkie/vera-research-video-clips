# VERA

## Connect Chrome

1. Start your Research server. For local use, start the managed Research app. For a shared server, use its HTTPS address and your own registered VERA account.
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select this directory. Pin **VERA** in the Chrome toolbar.
3. In the extension’s **Options**, enter the VERA address and select **Connect to VERA**. Allow access to that server when Chrome asks.
4. Enter the eight-digit code from Options in the VERA approval window. Check the account name and choose **Connect Chrome**. You can close every VERA tab once connected.

You can save to projects where your account has write access. After the first connection and project list have been verified, confirmed saves can wait locally if VERA is unreachable. They are sent automatically when VERA returns, including after Chrome restarts. Settings lists waiting saves; reconnect to the original account if the connection expires. If VERA answers that a PDF's or audio file's own website is too slow, the save window says so at once and nothing is queued. A waiting save that gets that answer stops, and Settings offers **Try again** and **Remove**. The connection lasts 30 days. Choose **Disconnect…** in Options to revoke it sooner. If you lose access to the installed extension, sign in to your Research server and open `/?chrome-connections` to disconnect all extensions for your account.

For the [Producer’s Mac pilot](../../docs/operations/mac-pilot-hosting.md#open-research-offline-on-the-producers-mac),
open the private launcher in Chrome first. Use the local website address
(for example, `http://127.0.0.1:43212`) in Options and approve the code
in the same Chrome profile. The launcher file and its contents stay private.

## Capture

| While browsing                          | Action                                                                                                                          | What you can save                                                                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select text on an article               | Choose **Log quote** in the toolbar, use the selection’s VERA context menu, or use the Log quote shortcut configured in Chrome. | Save the exact words, the pictures and the page, with optional topics and a note. A second quote from the same article joins its existing source. Add the speaker later in Research. |
| Browse a web page                       | Choose **Save page** in the toolbar, use the page’s VERA context menu, or use the Save page shortcut.                           | Save the page details, readable article text when available, and the top and current views, with optional topics and a note.                                                         |
| Right-click an image                    | Choose **Save still**.                                                                                                          | Keep a copy with the page URL and available credit and alt text. If the browser cannot supply the image, the extension reports the failure.                                          |
| Right-click an audio or video file link | Choose **Save audio**.                                                                                                          | Register the linked file as an audio source. If topics are selected, VERA imports the public audio when you save and logs a full-length Library item with those topics.              |
| Watch a YouTube video                   | Choose **Save this moment** or **Save whole video**.                                                                            | Queue the video for transcription. Add your Why for a whole video, or attach a note to a verified playback position.                                                                 |

Pages and quotes save straight from the toolbar menu; no second window opens. The menu shows the project, topics and an optional note. **Save page** or **Log quote** closes it, and the toolbar icon shows progress, then a check mark. Keep the page in front until then. A shortcut or right-click saves at once, to the project you used last; open the menu afterwards to add topics and a note to that save.

An exclamation mark means a save needs you. Open the menu to see why, then choose **Try again**, or **Start over** to save something else first. If the page's tab is gone, the mark shows on every tab. Whatever was captured, and your note, stay on this computer: every menu lists them under **Unfinished saves**, also after Chrome restarts, and Settings lists them with **Remove**. A save that still needs its page has to be tried again from that page, with the same words highlighted for a quote.

Videos, stills, audio and PDFs still open a confirmation window, which shows the destination project before you save. **Cancel** discards the capture. Reloading the same confirmation window keeps an unsaved still and its entered fields until the capture expires (two minutes from creation). It does not recover a capture after closing the window or restarting Chrome.

A saved video opens with your saved Why in the same project. Choose Moment to log a separate timestamp when playback can be verified. You can save a position by itself, including 0:00. After saving a video or moment, the confirmation stays open until you choose **Open in Research** or **Close**, or press Escape. If the save is waiting to be sent, the message stays open with **Close** but without an **Open in Research** link.

If Chrome cannot capture a picture of a page or quote, the menu says some pictures are missing. Choose **Try again** while the original page and exact passage are still available. VERA adds missing pictures to the original capture without requiring a repair code.

Pictures reflect what Chrome can display in the active tab. A still shows a preview before you save it. For a PDF open in Chrome, choose **Save PDF** or use the Save page shortcut. The extension sends only the public link to Research (up to 20 MB); for a PDF on your computer, behind a sign-in, or whose link carries a key or session, download it and add the file directly in Research.

## Whole pages (switched off)

After the quick picture, the extension can save the whole page: the top 8,000 points, or further to reach your quote, as a picture with every visible word in place (#905). The whole-page switch remains off by default.

To try it, open the extension's **Options**, open Chrome's developer tools there, and run `chrome.storage.local.set({ longPageCapture: true })`. Use `false` to stop. To switch it on for everyone after approval, set `LONG_PAGE_DEFAULT` in `background.js` to `true`.

Don't switch it on for everyone until #905 is done.

- The menu closes at once. The extension saves the quick picture, then captures the whole page in the background and adds it to that save. The toolbar icon shows how far it is. Keep the page in front.
- Each photograph is compared with the words read from the page and with the one above it. One that doesn't match is taken again. If it still doesn't match, the menu explains why, keeps your quick picture, and offers **Try again**. If part of the page is all it can get, **Keep this part** saves that part instead. Until you choose, the extension holds the part in Chrome's storage on this computer, also after a restart. If VERA can't be reached, or another account is connected by then, it waits and is sent when the original account is connected.
- The page is scrolled once before the photographs, unless it has no scripts or frames and nothing left to load.
- A screen that still doesn't match gets one more round: VERA goes back to the last screen it checked, lets the page rest, and tries again, with the same checks.
- A page longer than VERA saves has no **Try again**, because another try would get the same part. The top of it is saved like a whole page.
- A sign-in or payment box that stops the page from scrolling is left alone. Only what is above or around it is saved. A banner or pop-up you can scroll past is left out of the picture, and put back afterwards.
- A page that scrolls inside a panel gives its first screen only. Words inside embedded frames, form fields and pictures aren't recorded. List numbers and text that a style sheet adds aren't either.
- `page-agent.js` runs in the page and puts it back when the capture ends, for any reason.

### Timing a toolbar save in a test profile

In a disposable Chrome profile, load the unpacked extension against a test Research server. Open the extension's service worker inspector from `chrome://extensions` and paste this into the worker console.

```js
globalThis.veraCaptureTimingSink = (sample) =>
  console.info("VERA toolbar capture timings (ms)", sample);
```

Save the same public page or test fixture with whole-page capture off and then on. Keep the viewport, zoom and display scale fixed. Each sample describes one worker attempt, with milliseconds measured from when the worker starts the accepted save.

- `quickReady` marks the end of the quick capture. Subtract `quickSend` from `quickReceipt` for the quick delivery wait. `quickQueued` means it went into the offline queue.
- With whole-page capture on, `longStart` follows the quick save. `tabRestored` marks when the worker has put the page back. Compare that time with `longReady` after encoding and `longReceipt` after delivery. A queued whole page records `longQueued`.
- `wholePage` gives preliminary scrolling, screenshot, retry, restoration and encoding timings. Stages can overlap. Compare elapsed milestones when measuring time to get the tab back or finish the save.
- `finished` marks the end of the attempt, including failed or queued attempts. Milestones for unreached stages are absent.

The hook receives only timings and counts. Remove it with `delete globalThis.veraCaptureTimingSink`. It also disappears on worker restart.

Offline delivery uses the Chrome [alarms permission](https://developer.chrome.com/docs/extensions/reference/permissions-list), which has no install warning. Confirmed payloads are retained in extension-origin IndexedDB, with the original save time and account, but never the installation key.

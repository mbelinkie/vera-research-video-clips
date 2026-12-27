# VERA Research Capture

## Connect Chrome

1. Start your Research server. For local use, start the managed Research app. For a shared server, use its HTTPS address and your own registered VERA account.
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select this directory. Pin **VERA Research Capture** in the Chrome toolbar.
3. In the extension’s **Options**, enter the VERA address and select **Connect to VERA**. Allow access to that server when Chrome asks.
4. Enter the eight-digit code from Options in the VERA approval window. Check the account name and choose **Connect extension**. You can close every VERA tab once connected.

You can save to projects where your account has write access. The server must be reachable. The connection lasts 30 days. Choose **Disconnect this extension** in Options to revoke it sooner. If you lose access to the installed extension, sign in to your Research server and open `/?chrome-connections` to disconnect all extensions for your account.

For the [Producer’s Mac pilot](../../docs/operations/mac-pilot-hosting.md#open-research-offline-on-the-producers-mac),
open the private launcher in Chrome first. Use the local website address
(for example, `http://127.0.0.1:43212`) in Options and approve the code
in the same Chrome profile. The launcher file and its contents stay private.

## Capture

| While browsing                          | Action                                                                                                                                   | What you can save                                                                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Select text on an article               | Choose **Log selected quote** in the toolbar, use the selection’s VERA context menu, or use the Log quote shortcut configured in Chrome. | Review the exact text, pictures and destination. Add an optional speaker, title, Topics and note. A second quote from the same article joins its existing source.       |
| Browse a web page                       | Choose **Save current page**.                                                                                                            | Save the page details, readable article text when available, and the top and current views.                                                                             |
| Right-click an image                    | Choose **Save image as still in VERA**.                                                                                                  | Keep a copy with the page URL and available credit and alt text. If the browser cannot supply the image, the extension reports the failure.                             |
| Right-click an audio or video file link | Choose **Save audio in VERA**.                                                                                                           | Register the linked file as an audio source in the chosen project.                                                                                                      |
| Watch a YouTube video                   | Choose **Send YouTube video** or its VERA context menu action.                                                                           | Queue the video for transcription. Add a comment about what to look for. If the player position is available, check **Include** beside the displayed time to attach it. |

The confirmation window shows the destination project before you save. **Cancel** discards the capture. Reloading the same confirmation window keeps an unsaved page, quote or still and its entered fields until the capture expires (two minutes from creation). It does not recover a capture after closing the window or restarting Chrome. Keep the source tab active until confirmation opens so Chrome can capture the intended views.

Submitting the same video again gives you a fresh comment field. In the same project, each deliberate save can add a separate comment or timestamp to the same source. Open the batch in Research or look under **Ready for review** to see the comments together with their authors. Research keeps a checked playback position as elapsed milliseconds on that source comment. You can save a position by itself, including 0:00.

If Chrome cannot capture a picture, the confirmation shows which view is missing. After saving, keep the picture repair code. Capture the same page or exact quote again, choose the original project, and enter the code under **Add missing pictures to an earlier save**. Research adds the available pictures to the original item.

Pictures reflect what Chrome can display in the active tab. Review their previews before saving. For a PDF open in Chrome, choose **Save PDF** or use the Save page shortcut. The extension sends only the public link to Research (up to 20 MB); for a PDF on your computer, behind a sign-in, or whose link carries a key or session, download it and add the file directly in Research.

## Whole pages (switched off)

After the quick picture, the extension can save the whole page: the top 8,000 points, or further to reach your quote, as a picture with every visible word in place (#905). It stays off until the Producer approves the [new progress words](../../docs/prototypes/issue-905/r1/index.html).

To try it, open the extension's **Options**, open Chrome's developer tools there, and run `chrome.storage.local.set({ longPageCapture: true })`. Use `false` to stop. To switch it on for everyone after approval, set `LONG_PAGE_DEFAULT` in `background.js` to `true`.

- The save window opens as before, and Save works at once. The whole page is captured meanwhile and added to that save. Keep the page in front, and the window open.
- Each photograph is compared with the words read from the page and with the one above it. One that doesn't match is taken again. If it still doesn't match, the save ends above it and says so.
- A sign-in or payment box is left alone. Only what is above or around it is saved.
- A page that scrolls inside a panel gives its first screen only. Words inside embedded frames, form fields and pictures aren't recorded. List numbers and text that a style sheet adds aren't either.
- `page-agent.js` runs in the page and puts it back when the save window lets go, for any reason.

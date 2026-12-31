# Approved by Matthew on December 30, 2026

VERA for Chrome lets researchers review and save selected quotes, pages, images, media links, and YouTube moments to a Research project where they can contribute.

## Build the package

Run `python3 scripts/package-chrome-extension.py` from the repository root with Python 3.9 or later. The ZIP is written to `out/chrome-extension.zip` by default. Pass a path as the first argument to write it elsewhere.

## Permissions

| Manifest permission                  | Why VERA uses it                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activeTab`                          | Temporarily read the current tab and take pictures of it after the researcher opens the toolbar menu, uses a VERA shortcut, or chooses a VERA command from the right-click menu.                      |
| `alarms`                             | Wake the extension periodically so it can send waiting captures when Research is reachable again.                                                                                                     |
| `contextMenus`                       | Offer VERA commands for selected text, images, and direct audio or video links in Chrome's right-click menu.                                                                                          |
| `scripting`                          | Run the capture code in the chosen tab to read selections and source details, measure quote highlights, check video playback time, and scroll and restore the page for pictures.                      |
| `storage`                            | Keep the VERA server address and connection key, remember the last project, cache the paired account and project list for offline saves, and keep short-lived capture state.                          |
| `https://vera.matthewbelinkie.com/*` | Optional. VERA's own server. Chrome asks for this access when the researcher chooses **Connect to VERA**, so the extension can connect to their account, list their projects and send what they save. |

The Store copy can connect to that address only. The unpacked extension in this repository can also use another HTTPS address or a server on the same computer, for development. `scripts/package-chrome-extension.py` makes the difference: it changes the manifest's optional host access and two lines of `connect.js`.

## Steps for Google's reviewer

These go in the dashboard's test instructions. They can't be used until VERA's public address is on and the test account exists.

> VERA needs an account. Use this one, which holds a sample project and no real research:
> Email: TO BE ADDED. Password: TO BE ADDED.
>
> 1. Install VERA. A welcome page opens. Choose **I have an account**.
> 2. Choose **Connect to VERA**, and choose **Allow** when Chrome asks about vera.matthewbelinkie.com.
> 3. A VERA page opens. Sign in with the account above. Type the eight-digit code shown on the extension's settings page, and choose **Connect**.
>
> In steps 4 to 7, if VERA opens a window for you to check what you're saving, choose the save button there. Nothing is saved until you do.
>
> 4. Open any public news article. Select a sentence, click VERA in the toolbar and choose **Log quote**.
> 5. Open a different news article, one you haven't saved anything from. Click VERA and choose **Save page**. (VERA doesn't offer **Save page** for an article that's already in the project.)
> 6. Right-click a picture in either article and choose VERA's command to save the still.
> 7. Open a public YouTube video, let it play, click VERA and choose **Save this moment**.
> 8. Choose **Open in Research** in the menu, or open https://vera.matthewbelinkie.com, to see what you saved.
> 9. To disconnect, open the extension's **Settings** and choose **Disconnect…**.

## Checking a build on your own computer

For VERA's developers. The Store copy can't connect to a local server, so load `apps/chrome-extension` for these steps, not the ZIP.

For local review, run `npm ci` from the repository root with Node.js 22 or later. Start the disposable Research fixture and wait for its ready message. Keep it running during the review. It uses a fresh catalog and supplies synthetic YouTube metadata to Research.

```sh
node --import tsx tests/e2e/extension-managed-fixture.ts
```

1. In a disposable Chrome profile, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select `apps/chrome-extension`, then pin VERA. Check that the welcome page opens.
2. Open `http://127.0.0.1:43112/`. Enter a test project name in **Create a project** and select **Create project**. Choose **I have an account** on the extension's welcome page. The settings show the default loopback address. To connect elsewhere, select **Use a different address** and enter the test server's address. Select **Connect to VERA** and allow the requested host. In the window headed **Connect Chrome**, check the displayed account, enter the eight-digit code under **Code from Chrome**, and select **Connect**. Wait for the connected confirmation, close the Research tabs, and check that the toolbar still lists the test project.
3. In a separate terminal, run the command below to print the synthetic article's sign-in URL. Open it in Chrome, select a sentence, and choose **Log quote**. In the capture window, check the text and destination. Use **View** to check the pictures, then choose **Back** and **Cancel**. Repeat with a topic and note, choose **Log quote** in the capture window, and open the saved source to verify the passage and note.

   ```sh
   node --import tsx --input-type=module -e 'import { createSyntheticExtensionFixture } from "./tests/e2e/extension-fixture.ts"; const fixture = await createSyntheticExtensionFixture(); console.log(fixture.origin + "/login");'
   ```

4. Check **Save page** at `/tall-short` on the synthetic article host. On the article, use **Save still** on the image and **Save audio** on the synthetic audio link. Leave topics empty on the loopback audio save so Research saves the link without downloading it. Check the saved sources in the chosen project. Use the browser test below to verify whole-video and moment saves. Research rejects loopback PDF links. See Matthew's questions for the **Save PDF** fixture.
5. In the extension's settings, select **Disconnect…**. Verify the disconnected status and check that the toolbar offers to connect again.

### Run the synthetic YouTube check

With the Research fixture still running, install Playwright Chromium and run the two synthetic watch-page tests from the repository root in another terminal. Playwright supplies the page and synthetic media when its disposable browser navigates to the watch URL. The tests pair to the fixture, create test projects, and check whole-video and moment saves, including playback times and notes. They use a staged copy of the extension with loopback access already granted. [Synthetic YouTube test details](extension-testing.md#research-275--synthetic-metadata-and-contributor-reuse)

```sh
npx --no-install playwright install chromium
VERA_EXTENSION_DESTINATION_URL=http://127.0.0.1:43112 \
VERA_EXTENSION_PROJECT_NAME='Synthetic store review' \
VERA_EXTENSION_PAIR=1 VERA_EXTENSION_CREATE_PROJECT=1 \
npm run test:e2e:extension:headless -- --grep 'Research #275'
```

Stop the fixture with Ctrl+C when finished. For another run, start it again with a fresh catalog.

## Data sent and destinations

The extension makes its pairing and project requests to the configured Research server, which for the Store copy is always `https://vera.matthewbelinkie.com`. Its gateway uses JSON under `/extension/v1/` and sends the installation's connection key in `X-VERA-Capture-Key` on authenticated calls. Gateway requests omit browser cookies.

- **Connection.** Sends a digest of a randomly generated installation key to start pairing. Opens the same server's browser approval page with the pairing request ID in the URL fragment. Connection checks, writable-project requests, and disconnect send the connection key with an empty JSON body.
- **Lookups before saving.** The toolbar and capture window send the selected project ID and source URL to look up an existing source, its topics or the researcher's saved Why. The request identifies a web page or PDF by its capture type and a YouTube video by its normalized URL. Topic suggestions send the text entered in the topic search to Research for the selected project.
- **Page and quote saves.** Send the project and request IDs, page URL, available title, author, publication, date and readable article text, plus screenshot bytes and dimensions when available. These pictures show the top of the page and the current view for a page save or the selected passage for a quote. Both can include chosen topics. Quotes also send the passage, available surrounding words and highlight coordinates, and any entered speaker, speaker title or note. Picture retries also identify the earlier capture.
- **Still saves.** Send the project and request IDs, image and source-page URLs, title, image bytes and format, and available alt text, credit, and chosen topics. To copy the image, the capture code first requests its URL from the host serving it. The browser can send cookies for a same-origin image request.
- **Audio, PDF and YouTube saves.** Send the project and request IDs. Audio sends the direct media URL, source-page URL, an available title and selected topics. PDF sends the public PDF URL and selected topics. YouTube sends the normalized video URL and selected topics, plus either an edited Why and its version or a playback time and optional moment note. This is what the extension sends to Research. Research can fetch or process source media separately.
- **Whole-page pictures.** If this feature is enabled, it can add picture strips, page dimensions and layout, visible words and paragraphs with their positions, and capture warnings to a saved page or quote. The upload identifies the earlier capture in the same project. If the save window closes with a partial picture held locally, the extension can send it then or retry when Chrome starts. Whole-page capture is off by default.
- **Save metadata.** Regular saves and retries both send the original account ID and the time the save was recorded to the paired Research server. The extension keeps pending capture data in Chrome on the researcher's computer and sends it to that server when the save can go through.
- **Account availability.** The welcome screen and disconnected toolbar can request `/cloud-api/auth/registration-capability` on Research. A fresh installation checks the default address, which is VERA's own server in the Store copy. The request asks for an enabled flag and sends no account credentials. If the visitor chooses the account-request link, Chrome opens the Research page where the visitor can enter their details.
- **Opening a saved source or project.** When the researcher follows a link from the extension into Research, the link can include the project ID and, for a saved source, the source ID.

Code references for the data list are [connection and registration](../apps/chrome-extension/connect.js), [settings](../apps/chrome-extension/options.js), [toolbar](../apps/chrome-extension/popup.js), [capture collection](../apps/chrome-extension/background.js), [image retrieval](../apps/chrome-extension/content.js), [save requests](../apps/chrome-extension/confirm.js), [held page uploads](../apps/chrome-extension/src/held-page.mjs), and [waiting saves](../apps/chrome-extension/src/offline-saves.mjs).

## Answers for the dashboard's privacy tab

| Question                                                                | Answer                                                                                                      |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Single purpose                                                          | VERA for Chrome saves the quotes, pages, pictures and videos a researcher chooses to their project in VERA. |
| Remote code                                                             | No. All the code is in the package.                                                                         |
| Personally identifiable information                                     | Yes. The name and ID of the connected VERA account, and any names in what is saved.                         |
| Authentication information                                              | Yes. A connection key for the researcher's VERA account. It never sees their password.                      |
| Web history                                                             | Yes. The address of a page when the menu is opened there or something is saved from it. No other browsing.  |
| Website content                                                         | Yes. The words, pictures and links the researcher saves.                                                    |
| Health, financial, personal communications, location, user activity     | No. These are never sought out. A researcher could save a page that contains them.                          |
| Sold, or used for anything other than the single purpose, or for credit | No to all three.                                                                                            |

## Before submitting

- PR #1208 moves saving into the toolbar menu. Read the data list and the reviewer steps again once it lands, and retake the pictures if the screens change.
- Store wording and pictures: [listing](chrome-web-store-listing.md). Privacy policy: [approved text](chrome-extension-privacy-policy.md).
- Account requests must be switched on in VERA. Until then the extension hides **Ask for an account**, which the listing describes.
- Fill in the policy's date and contact address, and publish it on VERA's site.
- Create the reviewer's test account once VERA's public address is on: one sample project, no real research. Matthew chooses its password.

Matthew decided on December 30, 2026: VERA keeps `https://vera.matthewbelinkie.com`, the removal times in the policy stand, and Google's reviewer gets a test account.

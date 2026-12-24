# Opening very long transcripts (#777)

A saved three-hour transcript (30,000 words) should open, and switch to, in
under 500 ms: the median of five samples on hosted CI.

## Where the time goes on `main` (`9157522`)

Twelve hosted runs of the #694 playback test on 2026-12-23 gave open medians of
666–1034 ms and switch medians of 563–838 ms. The runners differ that much, so
the fix needs room to spare.

In a development container the same test gives 1196 ms to open and 882 ms to
switch. From the click to visible words, a separate profile of that build shows:

| Part                                           | Time       |
| ---------------------------------------------- | ---------- |
| Receiving the clip-evidence response (11.1 MB) | 240–340 ms |
| `JSON.parse`                                   | 60–70 ms   |
| Validating both copies of the words            | 200–280 ms |
| Preparing the words and rendering              | 90–140 ms  |
| Of which layout                                | 50–75 ms   |

An English video has one stored track, and the response carries it twice, as
`english` and as `original`. Each word is also an object that repeats its field
names and its caption's 36-character ID. The page has about 1,900 elements, so
drawing is the smaller part.

The Mac app has a harder limit. `DesktopApiResponseSchema` refuses a response
over 4,000,000 characters, so the 11.1 M response for this transcript cannot
open there at all. Sending the words once gives 5.57 M, still too big.

## The compact form

`GET /api/projects/:projectId/transcripts/clip-evidence/:youtubeVideoId?form=compact`

```jsonc
{
  "form": "compact",
  "transcriptVersionId": "…",
  "preferredLanguage": "en",
  "english": {
    "track": {/* unchanged */},
    "segments": [/* unchanged */],
    "words": {
      "runs": [[0, 10]], // [caption, number of words], in word order
      "id": ["…"],
      "ordinal": [0],
      "text": ["…"],
      "startMs": [0], // null: this word has none
      "endMs": [360],
      // Present only when some word has one; null for the words that do not:
      // endTiming, timingConfidence, alignmentStatus
    },
  },
  "original": "english", // the same track, or a track of its own, or absent
  "preferred": {/* a track, when there is one */},
  "preferredTranslationVersionId": "…",
}
```

- **Words once.** `"original": "english"` is sent only when the catalog says the
  original _is_ the English track: the same object, compared before validation,
  because validating copies it. A foreign video's original is always sent in
  full. An absent original still means "not available".
- **Columns are lossless.** Runs keep the word order and caption IDs exactly. A
  run names its caption by position in `segments`, or by ID when it is not
  there. `null` is never a valid value in the normal form, so it can only mean
  "absent".
- **Full validation stays.** The server validates its output with the existing
  `PublishedClipEvidenceTracksSchema` before encoding it. The page rebuilds the
  normal form and applies every rule to every distinct track, once. Only then is
  `original` pointed at the validated English. The schema has no rule that
  compares the two.
- **A quick check for words.** The page's security policy stops zod compiling its
  schemas, so checking 30,000 word objects took about 100 ms. A plain function,
  `isKnownValidToken`, applies the same word rules and can only say yes. If any
  word of a track is not a plain yes, the schema checks that whole track and
  decides. A randomized test compares the two on 40,000 words and fails if the
  schema gains a field.
- **Bounded.** Before building a word, the decoder checks that all columns have
  the same length and that the runs, all positive whole numbers, add up to it.
- **Unknown keys** in a track or its columns are dropped, as they are today, so
  a later optional column does not break installed apps. The top level stays
  strict, as it is today.

This form is about 2.8 MB for the test transcript. That fits the Mac app's
limit, but not every long transcript will: very short captions with measured
words come close to it, and a foreign video of this length carries two or three
different tracks and still does not fit. Raising the limit is a separate change.

## Compatibility

| Page or app                         | API | Result                                                     |
| ----------------------------------- | --- | ---------------------------------------------------------- |
| Older page, or an installed Mac app | New | Sends no `form`; gets today's response, byte for byte      |
| New page or app                     | Old | The old API ignores the query; the page accepts both forms |
| New page or app                     | New | Compact                                                    |

A query is the only choice that works everywhere: the Mac app's bridge lets the
page send a path but never a header, and a new path would return 404 from an
older API, which the page reads as "no transcript".

Unknown `form` values get today's response. Authorization, caching (`no-store`),
the #694 version read and every stored file are unchanged. No migration.

The older `/workspace` reader in `hosted-main.tsx` does not ask for the compact
form. It keeps working and gets no faster.

## Not chosen

- **Only leaving `original` out.** It already means "not available for logging".
- **Compressing the response.** It would not reduce parsing or validation, and
  the Mac app's limit applies after decompression.
- **A Web Worker.** The result still has to be copied back to the page.

## Drawing the text near the view first

With the compact form alone, hosted CI gave 499.6 ms to open: too close to 500
for runners that differ by hundreds of milliseconds. Laying out all 30,000 words
before showing the first ones was the largest part left.

A transcript over 3,000 words now draws its first 1,200 words, several screens.
The rest waits 300 ms, while the page's other requests, the player and any first
click are served, and then comes 3,000 words a frame. Drawing it straight away
competed with all of that. After about half a second the whole text is in the
page, as today, so Find, selection, the keyboard, copying, following playback
and scrolling work on real text and real positions. If playback is running, or
someone scrolls or does anything in the transcript before then, the whole text
is drawn at once.

The playback test limits the time to the first visible words. It also reports,
without a limit, when the last word is in the page.

CSS `content-visibility` was the first idea. The review below showed that
skipped paragraphs have only estimated heights, so jumps can land off target and
following playback can mistake the correction for the reader scrolling.

## Reading the transcript while the source loads

Opening a video from the Sources list used to read the source first and only
then ask for its transcript. The list row already names the video, so the
transcript is now asked for at the click, beside the source. This saves one
round trip, which is longer on a real network than in the test.

- From the list, it starts only from the row that was clicked, in the same project and with
  the same sign-in, and only for a valid YouTube identity.
- The server authorizes the two reads separately, as before. Nothing from the
  transcript shows until the source has answered.
- If the source is refused, or now names another video, the early answer is
  dropped, and the right transcript is read.

A saved clip opened from Library (#825) names its own video, so its transcript
is read at the click too. The words still wait for the source, and the clip then
opens at its saved range. If the source names another video, the early answer is
dropped as it is for the list.

The player does not start early. The path that starts it for a newly added video
also closes the whole source when its details are refused, and an ordinary source
must keep its Comments then.

The list itself appears a little sooner too: the browser's date formatting,
which took 10–15 ms to load for one month name, is replaced by the twelve names.

## Review before building

A fresh reviewer checked this design against the code. Each finding is settled:

| #   | Finding                                                                         | Settled                                                                                  |
| --- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | The server's parse copies both tracks, so "same object" was never true after it | Compared before the parse; tested through the real API                                   |
| 2   | The page would still validate the words twice                                   | `original` is linked after validation, inside the schema that remembers validated tracks |
| 3   | Test routes refuse or miss a URL with a query                                   | The performance route uses the real encoder; browser mocks match with or without a query |
| 4   | Refusing unknown word columns would break installed apps later                  | Unknown keys are dropped, as today                                                       |
| 5   | The Mac app claim holds only for some transcripts                               | Limit stated above; captions are named by position to save room; size is tested          |
| 6   | A hostile run count could exhaust memory                                        | Bounded before any word is built                                                         |
| 7   | `hosted-main.tsx` also reads this route                                         | Left on today's form; stated above                                                       |
| 8   | "Byte for byte" needs its own test                                              | Absent, unknown and repeated `form` are tested                                           |
| 9   | `content-visibility` moves scroll positions                                     | Not used; the rest of the text is drawn in the next few frames instead                   |

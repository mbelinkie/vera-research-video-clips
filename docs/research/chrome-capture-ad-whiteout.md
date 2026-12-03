# Automatic ad white-out in Chrome captures

Issue [#96](https://github.com/mbelinkie/vera-research-video-clips/issues/96). Base commit
`a10825b475bcb6f3e0f5a56aad7c6d9acd0e53f4`.

## Recommendation

Defer automatic masking. Chrome can white out a known rectangle without
disturbing the surrounding screenshot, but the top document's signals do not
reliably establish that the pixels belong to an ad. Even a precise publisher
label can describe an editorial embed. A future implementation would need a
trusted slot signal and a way to confirm that the slot does not overlap
article or quote pixels at capture time.

## Reproduce

Run `node apps/chrome-extension/test/fixtures/ad-whiteout.chrome.mjs` from the
repository root with the existing npm dependencies and Google Chrome installed.
The script uses a disposable headless Chrome instance and two loopback origins.
It takes Chrome viewport screenshots at the top and after scrolling to a passage.
It uses the extension's existing width-based rectangle mapping and writes
white into a local canvas after capture. Each mask must change pixels, every
masked pixel must end up opaque white, and all pixels outside the masks must
match the input. The script also checks encoded PNG dimensions, passage
pixels, and normalized quote coordinates. The comparison uses Chrome's
decoded RGBA samples.

The probe reads only the top-level DOM. This mirrors the current injection
target, while Playwright supplies the PNG in place of the extension's
`tabs.captureVisibleTab`. The experiment covers viewport snapshots and leaves
the extension's stitched top capture, navigation guards, and upload path
untested. Chrome grants `activeTab` access to the main frame's origin, and
scripting defaults to the main frame. [Chrome activeTab documentation](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab),
[Chrome scripting documentation](https://developer.chrome.com/docs/extensions/reference/api/scripting).

## Measured result

Chrome 158.0.8127.91 produced two 1600 × 900 PNGs at device scale 2.
White-out changed 46,560 pixels in the top ad, 45,504 in the labeled frame,
and 46,560 in the inline ad. Zero pixels changed outside the masks or inside
the passage highlight. The passage highlight measured 567 × 43 pixels at
(40, 428) before and after processing.

## Fixture outcomes

| Case                                                         | Observable signal                                                                                    | Outcome                                                                                                                                                                                                 |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicitly labeled standalone and inline ads                 | An aside with an exact Advertisement accessibility label and a visible rectangle                     | Both fixture ads are masked, one in each capture.                                                                                                                                                       |
| Labeled cross-origin ad frame                                | The outer iframe title and rectangle are readable while the frame document is inaccessible           | The labeled fixture is masked. The same title on an editorial embed incorrectly selects it as a candidate, so the title is insufficient on its own.                                                     |
| Unlabeled cross-origin ad frame                              | Frame bounds and source are visible. The bytes behind the frame are inaccessible to the top document | Preserved. The ad and the weather embed use the same URL, so source and dimensions cannot distinguish them in the fixture.                                                                              |
| Sticky or fixed ad                                           | The candidate or any ancestor has computed position `sticky` or `fixed`.                             | The directly sticky ad and the labeled frames inside sticky and fixed wrappers remain visible. The probe excludes these placements because they can overlap editorial content or move between captures. |
| Partially visible labeled ad                                 | Its rectangle crosses a viewport edge.                                                               | The bottom-edge fixture remains visible. The probe requires the entire rectangle to fit in the viewport.                                                                                                |
| Article image, sponsor mention, text-only ad, ordinary embed | Ad-like class names, ad-related words, and third-party framing                                       | Preserved. Those signals alone are ambiguous, so the text-only ad is missed by design.                                                                                                                  |

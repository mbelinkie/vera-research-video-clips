# Research pilot QA evidence

Use this template for one Research problem at a time. Describe what you observed,
rather than guessing the cause. You can copy or fill in the report without
creating an account or project. Use an already available, approved synthetic
example when possible. Share the report through the approved pilot reporting
channel supplied by the Producer.

## Copyable report

- **Summary:**
- **Build:** Version or release label/commit if visible or supplied; otherwise unknown.
- **Surface and environment:** Desktop or web; OS and browser/version if known.
- **Starting state:** Synthetic fixture or relevant screen/state; role if relevant, without account details.
- **Steps to reproduce:**
  1. First action.
  2. Next action.
  3. Observe the result.
- **Expected result:**
- **Actual result:**
- **Impact and workaround:** What work is blocked or made harder? Is there a safe alternative?
- **Severity (suggested):** Critical / high / medium / low / unknown.
- **Repeatability (frequency):** Failures out of attempts, or once/not retried. Note whether a safe reload changed the result, if tried.
- **Safe evidence (optional):** Non-sensitive description of a visible error or approved synthetic screenshot; omit if unsure.

Suggested severity is a triage aid, not a release decision: critical for potential
data loss or unauthorized access, high for an essential workflow blocked without
a safe workaround, medium for a significant problem with a workaround, and low
for a minor inconvenience. The team confirms severity. Do not deliberately repeat
a potential data loss or access problem just to collect more evidence.

## Synthetic example (illustrative only)

This is a fictional report about shipped transcript Find behavior, not a
confirmed defect or an executed test.

- **Summary:** Enter on a transcript search match does not move the player.
- **Build:** Example pilot build (fictional label).
- **Surface and environment:** Web; example macOS 15 / Chrome, browser version unknown.
- **Starting state:** Already available synthetic "A fixture video" with a ready transcript; player paused at 0:14.
- **Steps to reproduce:**
  1. Open the synthetic video's transcript.
  2. In Search transcript, enter `heat isl` and confirm the match count is `1 of 1`.
  3. Press Enter while the search field has focus.
- **Expected result:** Navigate to the match and seek the player to about 0:36; the search field stays focused.
- **Actual result:** In this fictional example, the field still says "1 of 1" and remains focused, but the player stays at 0:14.
- **Impact and workaround:** Finding a passage is slower; manually seeking to the known passage still works.
- **Severity (suggested):** Medium.
- **Repeatability (frequency):** 2 failures in 2 attempts (fictional); reload not tried.
- **Safe evidence (optional):** Text description above; no attachments.

## Keep evidence safe

Use synthetic names and content. Exclude real user content (transcripts,
subtitles, notes, tags, media, and source URLs), account details, credentials,
tokens, cookies, headers, private or presigned URLs, object keys, private paths
and filenames, commands/output, raw logs, and network captures. Do not include
contact information unless you explicitly consent to sharing it.

A plain-text report is enough; diagnostics are not needed. Only attach an
approved screenshot of synthetic data if it contains no sensitive information.
Review the entire report and any attachments before sharing; omit uncertain
details and describe the symptom instead. No developer tools, account or
project provisioning, or live-source jobs are required to complete this report.

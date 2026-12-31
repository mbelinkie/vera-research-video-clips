# Source loading before the rework (#1178)

[Run 52597348760](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52597348760)
at 62326b4e ran for an hour with six tabs and 211 word-timing jobs.
The largest measured costs were as follows. Request times overlap and cannot
be added to get page time.

1. Page work and request chains. Median clip logging grew from 2.95 to
   6.29 s while the save request stayed roughly flat. Source opens reached
   6.4 s (111 of 1,239 over 5 s), yet no request exceeded 1.6 s.
2. Library source lookups took 1,511 server seconds across 44,516 GETs.
   Each distinct source on a page gets its own polling reader.
3. Item lists took 1,227 s. Calls per round grew from 8.4 to 18.7. The
   video rail pages through all clips **for that source** every four seconds.
   This differs from fetching every item in the project.
4. Clip saves took 780 s, recording opens 647 s and transcript reads 614 s.
   The compact response parses already verified tracks again on the API thread.

Both 500s were deadlocks recording opens. The membership writer locks the
project for update then the member for update. Library writes can hold the
member for share before a foreign key check needs the project. The report
does not identify the other participant in either cycle.

No connection timed out. Publish proximity showed no measurable penalty.
The December 28 failure remains unexplained, as do the seven failed browser
actions. Keep the worker, pool limits and measurement unchanged.

## Matching 60-minute comparison

[Before at 62326b4e](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52597348760)
and [after at 8327d97c](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52636715309)
used PostgreSQL, two people with three tabs each and continuous 30,000-word
timing jobs. The [after report](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52636715309/artifacts/18198125311)
preceded the bounded retry, older-API fallback and rate-limit correction.
Paired times are medians in the first and last ten minutes.

| Measure                          | Before                | Expected change                      | After         |
| -------------------------------- | --------------------- | ------------------------------------ | ------------- |
| Server errors (5xx)              | 2 deadlocks in opened | 0 with consistent lock order         | 0             |
| Opens over 5 s                   | 111 of 1,239          | 0                                    | 0 of 1,604    |
| Worst source open                | 6.4 s                 | At most 5 s                          | 4.996 s       |
| Open source                      | 3.68 / 4.26 s         | Faster                               | 2.61 / 2.72 s |
| Log clip                         | 2.95 / 6.29 s         | Less growth as clips accumulate      | 1.91 / 2.57 s |
| Search Library                   | 2.02 / 2.84 s         | Faster                               | 1.45 / 1.80 s |
| Individual source GETs           | 44,516                | Fewer for text rows                  | 15,850        |
| Item-list GETs                   | 16,286                | Fewer repeat reads                   | 15,168        |
| Transcript GET p95               | 745 ms                | Lower with one fewer validation pass | 494 ms        |
| API memory, start / end          | 326 / 647 MiB         | Monitor                              | 321 / 616 MiB |
| Published timing jobs / attempts | 211 / 211             | All published                        | 217 / 217     |
| Failed page actions              | 7                     | Fewer                                | 191           |

## Why saves were refused

Both runs used browser admission. The baseline recorded two browser errors
and two 500s, with no evidence of a 429 affecting a save. The faster run
recorded 1,595 HTTP 429s. Of 343 slow or failed actions, 97 failed while
logging clips, 81 while editing clips and 13 while switching projects.

The API counted three automatic POSTs (opening a project, marking a Library
visit and refreshing keyword hits) alongside saves. The rolling five-minute
limit is 600 per person across projects and 2,400 per project. Using the
route totals for those POSTs and item creates and edits, the first run
averaged about 480 requests per person per five minutes. The second
averaged about 589 before adding refused requests, or about 655 with them.
These are estimates across both people. The report does not name the
limiter for each refusal.

Three continuously visible Sources lists polling every four seconds use
about 225 of 600 places in five minutes. Hidden tabs stop polling. Opening
and visiting are event-driven. Three tabs alone should not hit the limit.
At that polling rate, reaching it would require another 375 requests
in five minutes, or 75 per minute, sustained across the tabs.

## Sources list refusals after separating saves

[Run 52717868325](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52717868325)
at 66a915a5 used the same hour-long settings. No saves were refused, no
500s occurred, and none of 1,940 opens exceeded five seconds (worst 3.7 s).
Of 45 failed actions in 13,558, 42 waited for Sources after a project
switch or reload. The failures clustered across all six tabs roughly every
five minutes. The API returned 429 for 770 keyword pages, 242 opens and
141 Library visits.

Those three POSTs still shared a rolling counter. The keyword page is a
read that sends the query and known revisions in the body. Its own counter
now has the same ceilings, independent of visits and saves. Authorization,
byte limits and concurrent request limits still apply. The visible list
already polled every four seconds, but ignored Retry-After. The trace alone
does not explain why polling appeared to stop. Check list recovery and
refusal counts again on the next matching run.

The other three timeouts occurred while editing clips in minutes 51–57.
The action includes locating the new row after clearing search, opening
the editor and waiting for a matching PATCH response. The summary does
not establish which step failed.

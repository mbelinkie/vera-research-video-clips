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
timing jobs. The second run preceded the bounded retry and older-API fallback.

| Measure                                                     | Before                | Expected change                                   | After          |
| ----------------------------------------------------------- | --------------------- | ------------------------------------------------- | -------------- |
| HTTP 500s                                                   | 2 deadlocks in opened | 0 with consistent lock order                      | 0              |
| Source opens completed / failed                             | 1,239 / 1             | No failed opens                                   | 1,604 / 0      |
| Opens over 5 s                                              | 111                   | 0                                                 | Pending report |
| Worst source open                                           | 6.4 s                 | At most 5 s                                       | Pending report |
| Individual source GETs per round, first to last ten minutes | 33.6 to 37.8          | Fewer for text rows, thumbnails still independent | Pending report |
| Item GETs over the hour, including aborted requests         | 16,286                | Fewer repeat reads                                | 15,168         |
| Median time to log a clip, first to last ten minutes        | 2.95 to 6.29 s        | Less growth as clips accumulate                   | Pending report |
| Transcript GET p95                                          | 745 ms                | Lower with one fewer validation pass              | 494 ms         |
| All page actions p95                                        | 5.07 s                | Lower                                             | 3.39 s         |
| Failed page actions                                         | 7                     | Fewer                                             | 191            |
| Browser errors                                              | 2                     | Fewer                                             | 1,583          |
| Published timing jobs / attempts                            | 211 / 211             | All published                                     | 217 / 217      |

The job summary combines slow and failed actions. Of 343 such actions,
97 failed while logging clips, 81 while editing clips and 13 while
switching projects. The other 152 took over five seconds across all
actions. Only the [detailed report](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52636715309/artifacts/18198125311)
can show how many of those were source opens and what the browser reported.
The five-second goal remains unverified. A one-minute embedded run cannot
supply the missing measurements.

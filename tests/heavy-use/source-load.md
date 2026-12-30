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

Use the same GitHub PostgreSQL workload with two people, three tabs each
and continuous 30,000-word timing jobs. The first
[follow-up run](https://github.com/mbelinkie/vera-research-video-clips/actions/runs/52636715309)
started before the retry and older-API corrections. Record the revision
with each result. A one-minute embedded run cannot fill the last column.

| Measure                             | Before (52597348760)        | Expected change                                   | After (60 min) |
| ----------------------------------- | --------------------------- | ------------------------------------------------- | -------------- |
| HTTP 500s                           | 2, both deadlocks in opened | 0 with consistent lock order                      | Pending        |
| Opens over 5 s                      | 111 of 1,239                | 0                                                 | Pending        |
| Worst source open                   | 6.4 s                       | At most 5 s                                       | Pending        |
| Open p95, first to last ten minutes | 4.75 to 5.62 s              | Lower late in the hour                            | Pending        |
| Individual source GETs per round    | 33.6 to 37.8                | Fewer for text rows, thumbnails still independent | Pending        |
| Item GETs per round                 | 8.4 to 18.7                 | Less growth from reloading previous clip pages    | Pending        |
| Median time to log a clip           | 2.95 to 6.29 s              | Less growth as clips accumulate                   | Pending        |
| Transcript GET p95                  | 745 ms                      | Lower with one fewer validation pass              | Pending        |
| Failed page actions                 | 7                           | Check each failure separately                     | Pending        |

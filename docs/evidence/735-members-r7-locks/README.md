# The five Members locks against r7, compared by the fidelity tool (#735)

Each picture shows the r7 design on the left and the app on the right. Green
marks the Editor sentence. Red marks the six other sentences where the app
keeps its own words. Outside the marked lines the tool counts 0 different
pixels and 0 structure differences, at both sizes.

The five locks compare with r7, and each marked sentence is a named exception.

| Words                | r7 says                                                                                  | The app says                                                                                         | Views                                                     |
| -------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Editor               | Write the script and do everything in Research. Can’t change settings or manage members. | Research and write the script. Can’t change shared settings or manage members.                       | all but first invite                                      |
| Invite help          | They get an email and show here as pending until they accept.                            | They show here as pending until they accept.                                                         | all five                                                  |
| Producer             | Everything in both modes, including settings, managing members, approving and releasing. | Manage Research, settings and members; only the Owner can delete or transfer ownership.              | all five                                                  |
| Researcher           | Everything in Research. In Authoring, read and comment only.                             | Read and write Research items. Can’t change shared settings or manage members.                       | all but first invite                                      |
| Change your own role | … change settings or members, and only another Producer could change it back.            | … manage members or change Producer-only settings. Another Producer would have to restore your role. | self-demote                                               |
| No account           | Ask Alex, then invite again.                                                             | Ask Alex Rivera, then invite again.                                                                  | no account, Producer                                      |
| Open to join         | Off. Only the owner can change this.                                                     | Off. Only the owner can enable this.                                                                 | no account (Producer), self-demote, leave; below the fold |

The Producer chose to keep the app's words in the red rows on
[#632](https://github.com/mbelinkie/vera-research-video-clips/issues/632#issuecomment-7998136632),
beside the earlier 600-wide picture. VERA sends no invitation email, so r7's
invite help would be untrue.

The build lead
[carried those approvals over](https://github.com/mbelinkie/vera-research-video-clips/pull/891#issuecomment-8054435296)
to the r7 window.

The first-invite test project has r7's project name.

Measure with the bundled Inter, as `design/fidelity/README.md` and CI do.
Another installed copy of Inter gives slightly different text widths.

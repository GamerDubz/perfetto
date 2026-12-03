# Perfetto UI

The [Perfetto UI](https://ui.perfetto.dev) visualizes traces in the browser.
It needs no install and runs locally: traces are not uploaded. Prefer
`trace_processor` + PerfettoSQL for measured numbers; use the UI when a
timeline, tracks, or flows help the human see the same conclusion.

## Open a trace

- Drag and drop a trace onto <https://ui.perfetto.dev>, or use **Open
  trace file** in the sidebar.
- Supported formats include Perfetto proto (`.pftrace` /
  `.perfetto-trace`), Chrome JSON, systrace/ftrace text, and others
  documented at <https://perfetto.dev/docs/getting-started/other-formats>.
- Several files at once can be merged onto one timeline (UI merge dialog).

Share links (`https://ui.perfetto.dev/#!/?s=<hash>` or `?url=...`) load a
hosted or permalinked trace; `trace_processor` can also load HTTP(S) URLs
and UI share links when querying from the CLI.

## Record from the UI

For Chrome or when a GUI recorder is easier than a config file:

1. Open <https://ui.perfetto.dev/#!/record>.
2. Pick the target platform (Android via WebUSB/adb, Chrome, Linux via
   websocket/`tracebox`, etc.).
3. Configure probes, then start/stop recording and download the trace.

For Android and Linux from a coding agent, prefer the CLI helpers (see
Related workflows) so configs stay reproducible. Example TraceConfigs
live under `$SKILL_ROOT/infra-references/example-configs/`.

## Navigation cheat sheet

Grounded in <https://perfetto.dev/docs/visualization/perfetto-ui>:

- **WASD**: zoom (W/S) and pan (A/D); Shift+drag pans; Ctrl+wheel zooms.
- Click a slice for **Current Selection** details; `.` / `,` move to
  adjacent slices on the track; `F` fits the selection.
- Use the **Query** page in the UI for ad-hoc PerfettoSQL on the loaded
  trace when the human is already in the browser; keep large or scripted
  analysis on the CLI warm session.

Further UI topics: debug tracks, deep links, embedding, and automation
are documented under <https://perfetto.dev/docs/visualization/>.

## Related workflows

- Recording from a connected Android device (CLI helpers): [recording_android_traces.md]($SKILL_ROOT/infra-references/recording_android_traces.md)
- Recording on a Linux host (CLI / tracebox): [recording_linux_traces.md]($SKILL_ROOT/infra-references/recording_linux_traces.md)
- Prefer SQL numbers over timeline browsing: [querying.md]($SKILL_ROOT/infra-references/querying.md)

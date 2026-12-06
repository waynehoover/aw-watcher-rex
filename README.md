# aw-watcher-rex

An [ActivityWatch](https://activitywatch.net) watcher for [Rex](https://www.superlogical.com/rex), the terminal workspace by Superlogical. It records which Rex session you are looking at and which program runs in its focused pane, so ActivityWatch can tell you things like "3h of Claude in session `api`, 40m in a shell, 20m in Codex".

ActivityWatch's window watcher already sees Rex windows (app `Rex`, title `<tab> - <session>`), so it can total time per session. It cannot see what runs inside the pane: aw-watcher-rex adds the program, the process, the working directory and the project.

## How it works

Every 5 seconds the watcher:

1. reads the current event of ActivityWatch's own window watcher. If the frontmost app is not Rex, it sends nothing;
2. matches the window title `<tab> - <session>` against `rex session list` to find the session on screen. When labels make the title ambiguous (`logs - web - staging`), the session whose active tab has the matching label wins;
3. asks Rex (`session.view`) for the session's active tab and focused pane, and (`block.method process`) for the pane's foreground process and its working directory;
4. sends a heartbeat to the bucket `aw-watcher-rex_<hostname>`.

Heartbeats with the same data merge into one event, so a long stretch in one pane is one event. When the pane, program or directory changes, the previous event is carried up to the switch, so no time falls between events. When you leave Rex, the next event starts fresh instead of merging across the time you were away. AFK time is left to aw-watcher-afk: intersect with its not-afk events in queries, as the ActivityWatch dashboard does (see below).

Rex has no API that says which session the app is showing, which is why the watcher leans on aw-watcher-window. The default ActivityWatch install runs it.

### Agent spaces

Coding agents often work in tabs you never look at. So every 30 seconds the watcher also goes through every tab in every session on the local Rex server, focused or not, and records each tab that runs an agent to a second bucket, `aw-watcher-rex-spaces_<hostname>`. It works with any agent:

- **Agents that report their status to Rex** (Claude Code does, as `working`, `blocked` on you, `idle` or `done`) are recorded with that status.
- **Known agents that report nothing**: Codex, Gemini, OpenCode, Aider, Goose, Copilot, Amp, Cursor, Crush and Qwen, found by their process name or command line (the `AGENTS` list in the code). They count as `working` while their process and its children use CPU (at least 2.5% of one core over a pass, set with `AW_REX_BUSY_CPU`) and `idle` otherwise. A working agent streams output, runs tools and animates its spinner; an idle one waiting for you uses next to none.
- **Any other program that reports its status to Rex** counts too, under the name it reports, while a program of that name or an interpreter (node, bun, deno, python) runs in front. With anything else in front, its last report is taken as left over and the tab is `exited`.

A tab's state is its busiest agent pane's. The time a tab spends in each state gives two numbers per tab:

- **open time**: the sum of all its events, from when the agent appeared to when the tab closed;
- **working time**: the sum of its `working` events.

These are wall-clock times, not intersected with AFK, since agents work while you are away.

Many tabs are open at once, which ActivityWatch heartbeats (one running event per bucket) cannot record, so the watcher keeps each tab's current stretch in memory and writes it as a finished event when the tab's state, label or directory changes, when the tab closes, when the watcher stops (SIGTERM, SIGINT or SIGHUP), and every 10 minutes while nothing changes. So an unchanged tab open for 25 minutes is three events: 10, 10 and 5 minutes. Recent time shows up in ActivityWatch up to 10 minutes late, and a crash loses up to that much. Writes that fail are kept and retried, so an ActivityWatch outage delays them without losing time. Only one watcher can write to a bucket at a time (it holds a localhost port derived from the bucket name), so a second copy refuses to start rather than double the totals. Turn agent spaces off with `--no-spaces`.

### Phone time with Collie

If you drive Rex from a phone with [Collie](https://colliepwa.dev), the watcher also records which tab the phone has open, to `aw-watcher-rex-remote_<hostname>`. While Collie shows a pane, it stamps that pane in its activity file (`~/.local/state/collie/activity.json`) every few seconds; the watcher turns each stamp into a heartbeat, so the time between stamps of one tab, less than 20 seconds apart, counts. When the phone locks or leaves the pane, the stamps stop and so does the time. This needs no setup: it starts recording when that file appears, and `--no-collie` turns it off. One phone at a time: with two clients on different panes, the pane already being recorded keeps counting while it stays open. The Mac's AFK watcher sees phone time as away, so this bucket is not intersected with AFK.

## Requirements

- macOS with ActivityWatch running, including aw-watcher-window (the default) with the Accessibility permission it asks for, since window titles need it
- Rex, with the `rex` CLI on `PATH` (or set `REX_BIN`)
- [Bun](https://bun.sh) 1.3 or newer

## Install and run

```sh
git clone https://github.com/waynehoover/aw-watcher-rex.git
cd aw-watcher-rex
bun aw-watcher-rex.ts --once      # print what it would send now, send nothing
bun aw-watcher-rex.ts             # run
```

There are no dependencies to install. `--once` prints a JSON line for the focus event, or the reason it would skip, then one for the agent tabs it sees (left out with `--no-spaces`), and, when Collie is installed, one for the tab a phone has open (left out with `--no-collie`):

```json
{"timestamp":"2026-01-05T17:02:11.410Z","bucket":"aw-watcher-rex_my-mac.local","data":{"session":"api","window":"server","program":"Claude","process":"claude.exe","cwd":"/Users/me/src/api","project":"api"}}
{"timestamp":"2026-01-05T17:02:11.410Z","bucket":"aw-watcher-rex-spaces_my-mac.local","spaces":[{"session":"api","window":"server","window_id":"window:0198...","agent":"claude-code","state":"working","cwd":"/Users/me/src/api","project":"api"}]}
```

or, with another app in front, a skip line in place of the first:

```json
{"timestamp":"2026-01-05T17:02:16.120Z","skip":"frontmost app is Safari"}
```

Options:

| Flag | What it does |
| --- | --- |
| `--once` | Look once, print the focus event and the agent tabs as JSON lines, send nothing |
| `--dry-run` | Keep polling and printing, send nothing |
| `--session LABEL\|ID` | Track that session whether or not Rex is in front (for testing); also turns off agent spaces |
| `--no-spaces` | Do not record agent spaces |

### Run at login with launchd

Save this as `~/Library/LaunchAgents/com.github.aw-watcher-rex.plist`, replacing `YOU` and the paths with yours:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.github.aw-watcher-rex</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/YOU/.bun/bin/bun</string>
    <string>/Users/YOU/src/aw-watcher-rex/aw-watcher-rex.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>REX_BIN</key>
    <string>/Users/YOU/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>/tmp/aw-watcher-rex.log</string>
</dict>
</plist>
```

`REX_BIN` can be any path to the Rex CLI, such as the one `which rex` prints. launchd gives agents a bare `PATH`, so give full paths. Then:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.github.aw-watcher-rex.plist
launchctl kickstart -k gui/$(id -u)/com.github.aw-watcher-rex   # restart after an update
```

## Configuration

All optional, through environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `AW_SERVER` | `http://localhost:5600` | ActivityWatch server |
| `AW_REX_POLL` | `5` | Seconds between polls |
| `AW_REX_PULSETIME` | poll + 2 | Heartbeats closer together than this merge; keep it above the poll interval |
| `AW_REX_BUCKET` | `aw-watcher-rex_<hostname>` | Bucket to write to |
| `AW_REX_HOSTNAME` | the machine's hostname | Hostname for the bucket name and to find this machine's window watcher bucket |
| `AW_REX_APP` | `Rex` | App name aw-watcher-window reports for Rex |
| `AW_REX_SPACES_POLL` | `30` | Seconds between passes over all agent tabs |
| `AW_REX_BUSY_CPU` | `2.5` | Percent of one core over a pass at which an agent that reports nothing counts as working |
| `AW_REX_SPACES_BUCKET` | `aw-watcher-rex-spaces_<hostname>` | Bucket for agent spaces |
| `AW_REX_COLLIE` | `~/.local/state/collie/activity.json` | Collie's activity file |
| `AW_REX_COLLIE_FRESH` | `20` | Seconds a phone's stamp on a pane counts for; stamps closer than this join up |
| `AW_REX_REMOTE_BUCKET` | `aw-watcher-rex-remote_<hostname>` | Bucket for the tab a phone has open |
| `REX_BIN` | `rex` | The Rex CLI |

### Programs

The `program` field comes from the foreground process name through the `PROGRAMS` table at the top of `aw-watcher-rex.ts`. The first regular expression that matches the lowercased name (without `.exe`), or failing that the basename of `argv[0]`, wins:

| Process | Program |
| --- | --- |
| `claude`, `claude.exe` | Claude |
| `codex` | Codex |
| `gemini`, `opencode`, `aider`, `goose`, `copilot`, `amp`, `cursor-agent`, `crush`, `qwen` | Gemini, OpenCode, Aider, Goose, Copilot, Amp, Cursor, Crush, Qwen |
| `python`, `python3.x`, `ipython`, `bpython` | Python |
| `zsh`, `bash`, `fish`, `sh`, `nu`, ... | Shell |
| `vim`, `nvim`, `vi` | Vim |
| anything else | the process name |

For agent spaces, when an interpreter (node, bun, deno, python) is in front, the watcher also reads the script it runs from the command line (skipping options and `run`/`x`/`exec`), so an agent started by an interpreter (`node .../codex.js`, `python -m aider`) is still recognised; the agent rows win over the interpreter ones. Add a row to map another tool.

## Data

Bucket `aw-watcher-rex_<hostname>`, event type `app.terminal.activity`, client `aw-watcher-rex`. Each event's `data`:

| Key | Example | Meaning |
| --- | --- | --- |
| `session` | `api` | Rex session label |
| `window` | `server` | Label of the session's active tab |
| `program` | `Claude` | Program, from the table above |
| `process` | `claude.exe` | Foreground process name in the focused pane |
| `cwd` | `/Users/me/src/api/lib` | Working directory of that process |
| `project` | `api` | Name of the git root above `cwd`, or of `cwd` itself |

Agent spaces: bucket `aw-watcher-rex-spaces_<hostname>`, event type `app.terminal.agent`. Each event's `data`:

| Key | Example | Meaning |
| --- | --- | --- |
| `session` | `api` | Rex session label |
| `window` | `fix login` | Tab label |
| `window_id` | `window:0198...` | Rex's ID for the tab, which stays the same when the label changes |
| `agent` | `claude-code` | Agents in the tab, from their status reports or their program, comma-separated |
| `state` | `working` | What the agent reported, such as `working`, `blocked`, `idle` or `done`; for an agent that reports nothing, `working` or `idle` from its CPU use; `exited` when the agent that reported is no longer running |
| `cwd`, `project` | | As above, from the first agent pane |

Phone time: bucket `aw-watcher-rex-remote_<hostname>`, event type `app.terminal.remote`. Each event's `data` has `session`, `window`, `window_id`, `cwd` and `project` as above, for the pane the phone has open, and `client` (`collie`).

## Queries

Paste into the ActivityWatch Query page, replacing `my-mac.local` with your hostname (the suffix of your `aw-watcher-afk_` bucket). Naming both buckets keeps the AFK data and the Rex data from the same machine. The Rex events are not flooded: the watcher already closes the gaps between them, and the gaps it leaves are time spent outside Rex. Time per session and program, counting only time you were not AFK:

```
afk = flood(query_bucket("aw-watcher-afk_my-mac.local"));
rex = query_bucket("aw-watcher-rex_my-mac.local");
rex = filter_period_intersect(rex, filter_keyvals(afk, "status", ["not-afk"]));
RETURN = sort_by_duration(merge_events_by_keys(rex, ["session", "program"]));
```

Use `["program"]` for time per program, `["session"]` per session, or `["project", "program"]` per project. The same query over the REST API:

```sh
curl -s localhost:5600/api/0/query/ -H 'Content-Type: application/json' -d @- <<'EOF'
{
  "timeperiods": ["2026-01-05T00:00:00Z/2026-01-12T00:00:00Z"],
  "query": [
    "afk = flood(query_bucket(\"aw-watcher-afk_my-mac.local\"));",
    "rex = query_bucket(\"aw-watcher-rex_my-mac.local\");",
    "rex = filter_period_intersect(rex, filter_keyvals(afk, \"status\", [\"not-afk\"]));",
    "RETURN = sort_by_duration(merge_events_by_keys(rex, [\"session\", \"program\"]));"
  ]
}
EOF
```

Open and working time per agent tab (no AFK filter, since agents work unattended):

```
spaces = query_bucket("aw-watcher-rex-spaces_my-mac.local");
RETURN = {
  "open": sort_by_duration(merge_events_by_keys(spaces, ["session", "window"])),
  "working": sort_by_duration(merge_events_by_keys(filter_keyvals(spaces, "state", ["working"]), ["session", "window"]))
};
```

Group by `["window_id"]` instead to keep two tabs with the same label apart and to keep a renamed tab together. Tab labels often carry what the tab is for, such as a ticket or pull request number, so grouping by a pattern in `window` gives time per piece of work. Tabs open at the same time each count their own time, so a sum across tabs can exceed the time that passed.

## Tests

```sh
bun test
```

## Limitations

- macOS only in practice: it needs aw-watcher-window to report Rex as the frontmost app.
- With several Rex windows open, the session comes from the focused window's title, so it follows whichever one is in front.
- If a title fits several sessions (labels containing ` - `, or two sessions with the same label) and the active tab labels do not settle it, that poll records nothing.
- Agent spaces look at every tab every 30 seconds, so open and working time are accurate to about that, and a stretch shorter than that may not be recorded.
- An agent only counts as `working` while it runs in front in its pane. For agents that do not report status, working is inferred from CPU use, so a long wait on a slow model reply with no spinner may count as idle, and a new agent counts as idle for its first pass (so `--once` always shows such agents as idle). CPU use is measured over the pass before each look, so CPU-based working time can be shifted by up to one pass, and a tool that starts and finishes between two passes is not seen. An agent missing from the `AGENTS` list that reports nothing is not tracked; add it to the list.
- Only sessions on the local Rex server are tracked. A session on a remote host (`rex -S HOST`) is not recorded.

## License

MIT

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

Rex has no API that says which session the app is showing, which is why the watcher leans on aw-watcher-window.

### Agent spaces

Coding agents often work in tabs you never look at. So every 30 seconds the watcher also goes through every tab in every session on the local Rex server, focused or not, and records each tab that runs an agent to a second bucket, `aw-watcher-rex-spaces_<hostname>`. A pane runs an agent when it reports a status to Rex (Claude Code does, through Rex's agent hooks: working, blocked on you, done) or when its foreground program is Claude or Codex. A tab's state is its busiest agent pane's.

Each agent tab has one event for as long as nothing about it changes. The event grows while the tab stays open, and a new one starts when its state, label or directory changes. That gives two numbers per tab:

- **open time**: the sum of all its events, from when the agent appeared to when the tab closed;
- **working time**: the sum of its `working` events.

These are wall-clock times, not intersected with AFK, since agents work while you are away. Turn this off with `--no-spaces`. The default ActivityWatch install runs it.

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

There are no dependencies to install. `--once` prints one JSON line, either the event or the reason it would skip:

```json
{"timestamp":"2026-01-05T17:02:11.410Z","bucket":"aw-watcher-rex_my-mac.local","data":{"session":"api","window":"server","program":"Claude","process":"claude.exe","cwd":"/Users/me/src/api","project":"api"}}
{"timestamp":"2026-01-05T17:02:16.120Z","skip":"frontmost app is Safari"}
```

Options:

| Flag | What it does |
| --- | --- |
| `--once` | Poll once, print the event as JSON, send nothing |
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
| `AW_REX_SPACES_BUCKET` | `aw-watcher-rex-spaces_<hostname>` | Bucket for agent spaces |
| `REX_BIN` | `rex` | The Rex CLI |

### Programs

The `program` field comes from the foreground process name through the `PROGRAMS` table at the top of `aw-watcher-rex.ts`. The first regular expression that matches the lowercased name (without `.exe`), or failing that the basename of `argv[0]`, wins:

| Process | Program |
| --- | --- |
| `claude`, `claude.exe` | Claude |
| `codex` | Codex |
| `python`, `python3.x`, `ipython`, `bpython` | Python |
| `zsh`, `bash`, `fish`, `sh`, `nu`, ... | Shell |
| `vim`, `nvim`, `vi` | Vim |
| anything else | the process name |

Add a row to map another tool.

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
| `agent` | `claude-code` | Agents in the tab, from their status reports or their program, comma-separated |
| `state` | `working` | `working`, `blocked`, `done` or `idle` as the agent reports it; `running` for an agent that reports nothing |
| `cwd`, `project` | | As above, from the first agent pane |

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

Tab labels often carry what the tab is for, such as a ticket or pull request number, so grouping the results by a pattern in `window` gives time per piece of work.

## Tests

```sh
bun test
```

## Limitations

- macOS only in practice: it needs aw-watcher-window to report Rex as the frontmost app.
- With several Rex windows open, the session comes from the focused window's title, so it follows whichever one is in front.
- If a title fits several sessions (labels containing ` - `, or two sessions with the same label) and the active tab labels do not settle it, that poll records nothing.
- Agent spaces poll every tab every 30 seconds, so open and working time are accurate to about that. An agent that stops reporting status (it exited) keeps its last state until the tab closes or changes.
- Only sessions on the local Rex server are tracked. A session on a remote host (`rex -S HOST`) is not recorded.

## License

MIT

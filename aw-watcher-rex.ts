#!/usr/bin/env bun
// aw-watcher-rex: an ActivityWatch watcher for the Rex terminal multiplexer.
//
// Every few seconds, while Rex is the frontmost app, it finds the focused pane
// of the Rex session on screen and sends a heartbeat with the session, window,
// program, process, cwd and project to an ActivityWatch bucket.
//
// Rex does not say which session the app is showing, so the watcher reads the
// current event of ActivityWatch's own window watcher: app "Rex", title
// "<window label> - <session label>".

import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const env = process.env;
function seconds(name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of seconds, got "${raw}"`);
  return n;
}
const pollSeconds = seconds("AW_REX_POLL", 5);
export const config = {
  server: (env.AW_SERVER ?? "http://localhost:5600").replace(/\/$/, ""),
  poll: pollSeconds,
  pulsetime: seconds("AW_REX_PULSETIME", pollSeconds + 2),
  rex: env.REX_BIN ?? "rex",
  hostname: env.AW_REX_HOSTNAME ?? hostname(),
  app: env.AW_REX_APP ?? "Rex",
};
const BUCKET = env.AW_REX_BUCKET ?? `aw-watcher-rex_${config.hostname}`;
const EVENT_TYPE = "app.terminal.activity";
const SPACES_BUCKET = env.AW_REX_SPACES_BUCKET ?? `aw-watcher-rex-spaces_${config.hostname}`;
const SPACES_TYPE = "app.terminal.agent";
const spacesPoll = seconds("AW_REX_SPACES_POLL", 30);

// Process name (lowercased, without ".exe") to program. First match wins; add rows here.
export const PROGRAMS: [RegExp, string][] = [
  [/^claude$/, "Claude"],
  [/^codex$/, "Codex"],
  [/^(python[\d.]*|ipython[\d.]*|bpython)$/, "Python"],
  [/^-?(zsh|bash|fish|sh|dash|ksh|tcsh|nu|xonsh)$/, "Shell"],
  [/^n?vim?$/, "Vim"],
];

export function classify(name?: string | null, argv0?: string | null): string {
  const clean = (s?: string | null) => (s ? basename(s).toLowerCase().replace(/\.exe$/, "") : "");
  for (const candidate of [clean(name), clean(argv0)]) {
    for (const [re, program] of PROGRAMS) if (candidate && re.test(candidate)) return program;
  }
  return name ?? "";
}

// Programs that count as agents when a pane reports no status of its own.
export const AGENTS = new Set(["Claude", "Codex"]);
// Most telling first: a tab with one pane working and one done is working.
const STATE_ORDER = ["working", "running", "blocked", "error", "idle", "done", "exited"];
const rank = (state: string) => { const i = STATE_ORDER.indexOf(state); return i < 0 ? STATE_ORDER.length : i; };

// What a pane's agent is doing, from Rex's program_status records (agents such as
// Claude Code report working, blocked or done) and its foreground program.
// null when the pane has never run an agent.
export function paneAgent(records: any[] | null | undefined, program: string): { agent: string; state: string } | null {
  const reported = (records ?? []).filter((r) => r?.effective_app || r?.app);
  const r = reported.sort((a, b) => rank(a.state) - rank(b.state))[0];
  const app: string | undefined = r && (r.effective_app || r.app);
  const running = AGENTS.has(program);
  // An agent in front that reports nothing, or whose report is another agent's leftover.
  if (running && !app?.startsWith(program.toLowerCase())) return { agent: program.toLowerCase(), state: "running" };
  if (!app) return null;
  // A status record outlives its agent: with no agent in front, the agent has exited,
  // whatever its last report said (even "working").
  return { agent: app, state: running ? (r.state || "unknown") : "exited" };
}

// The tab's state is its busiest agent pane's.
export function spaceState(panes: { agent: string; state: string }[]): { agent: string; state: string } | null {
  if (!panes.length) return null;
  const top = [...panes].sort((a, b) => rank(a.state) - rank(b.state))[0];
  return { agent: [...new Set(panes.map((p) => p.agent))].sort().join(","), state: top.state };
}

type Session = { session_id: string; label: string };

// Every way to read the title as "<window label> - <session label>", longest session
// label first. Labels can contain " - ", so "logs - web - staging" may be window
// "logs" in session "web - staging" or window "logs - web" in session "staging";
// poll() settles it by asking each candidate session for its active window's label.
export function sessionsFromTitle(title: string | undefined, sessions: Session[]): { session: Session; window: string }[] {
  if (!title) return [];
  return sessions
    .filter((s) => s.label && title.endsWith(" - " + s.label))
    .sort((a, b) => b.label.length - a.label.length)
    .map((s) => ({ session: s, window: title.slice(0, -(s.label.length + 3)) }));
}

// Not cached: it is a few stat calls per poll, and a later `git init` shows up at once.
export function project(cwd: string): string {
  if (!cwd) return "";
  const home = homedir();
  if (cwd === home) return "~";
  // Stop below $HOME: a git repo there (dotfiles) is not a project.
  for (let dir = cwd; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return basename(dir);
  }
  return basename(cwd);
}

const TIMEOUT_MS = 10_000;

async function rex(...args: string[]): Promise<any> {
  // --autostart=false: watching must never start a Rex server that is not running.
  const proc = Bun.spawn([config.rex, "--autostart=false", ...args], { stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (proc.signalCode) throw new Error(`rex ${args[0]} ${args[1] ?? ""}: timed out or killed (${proc.signalCode})`);
  if (code !== 0) throw new Error(`rex ${args[0]} ${args[1] ?? ""}: ${err.trim() || out.trim() || `exit ${code}`}`);
  return JSON.parse(out);
}

async function aw(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(config.server + "/api/0" + path, {
    ...init,
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // The message leaves out the query string, so one outage logs as one repeated error.
  if (!res.ok && res.status !== 304) throw new Error(`AW ${path.split("?")[0]}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 304 ? null : res.json().catch(() => null);
}

// The window watcher's bucket for this machine only: another machine's (synced or
// imported) must never decide what this one records. Looked up again whenever
// it reads as stale, in case aw-watcher-window moved to a new bucket.
let windowBucket: string | null = null;
const latest = async (id: string) => (await aw(`/buckets/${encodeURIComponent(id)}/events?limit=1`))[0];
// A stale event is one left over when the window watcher stopped; one from the
// future comes from a clock change. Either way it says nothing about now.
function fresh(ev: any): boolean {
  const age = ev ? Date.now() - (Date.parse(ev.timestamp) + ev.duration * 1000) : NaN;
  return Number.isFinite(age) && age <= Math.max(30, config.poll * 3) * 1000 && age >= -30_000;
}
async function frontWindow(): Promise<{ app?: string; title?: string } | null> {
  if (windowBucket) {
    const ev = await latest(windowBucket);
    if (fresh(ev)) return ev.data;
    windowBucket = null;
  }
  // Pick the bucket among this host's window buckets whose latest event is fresh.
  const buckets = Object.values(await aw("/buckets/")) as any[];
  const ids = buckets.filter((b) => b.type === "currentwindow" && b.hostname === config.hostname).map((b) => b.id);
  if (!ids.length) throw new Error(`no aw-watcher-window bucket for host ${config.hostname}; is aw-watcher-window running? (set AW_REX_HOSTNAME if its hostname differs)`);
  for (const id of ids) {
    const ev = await latest(id);
    if (fresh(ev)) { windowBucket = id; return ev.data; }
  }
  return null;
}

export type Activity = { session: string; window: string; program: string; process: string; cwd: string; project: string };

// One poll: what the focused Rex pane is running, or why there is nothing to send.
export async function poll(forceSession?: string): Promise<{ data?: Activity; skip?: string }> {
  // Check the front app first, so nothing calls Rex while another app is in front.
  const win = forceSession ? null : await frontWindow();
  if (!forceSession && win?.app !== config.app) return { skip: `frontmost app is ${win?.app ?? "unknown"}` };

  const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
  let session: Session | undefined, view: any, window: any;
  if (forceSession) {
    session = sessions.find((s) => s.label === forceSession || s.session_id === forceSession);
    if (!session) return { skip: `no session ${forceSession}` };
    view = await rex("api", "call", "session.view", JSON.stringify({ session_id: session.session_id }));
    window = view.windows.find((w: any) => w.window_id === view.active_window_id);
  } else {
    const candidates = sessionsFromTitle(win?.title, sessions);
    if (!candidates.length) return { skip: `Rex window title matches no local session: ${JSON.stringify(win?.title ?? "")}` };
    const seen = await Promise.all(candidates.map(async (c) => {
      const v = await rex("api", "call", "session.view", JSON.stringify({ session_id: c.session.session_id }));
      return { ...c, view: v, window: v.windows.find((w: any) => w.window_id === v.active_window_id), wanted: c.window };
    }));
    // One candidate: trust the title. Several (labels containing " - ", or two sessions
    // with the same label): exactly one active tab label must agree with the title.
    const pick = seen.length === 1 ? seen : seen.filter((c) => c.window?.label === c.wanted);
    if (pick.length !== 1) return { skip: "Rex window title fits several sessions" };
    ({ session, view, window } = pick[0]);
  }
  if (!window?.focused_block_id) return { skip: "no focused pane" };
  const proc = await rex("api", "call", "block.method",
    JSON.stringify({ session_id: session.session_id, block_id: window.focused_block_id, method: "process" }));
  const fg = proc.foreground ?? proc.child;
  if (!fg) return { skip: "focused pane runs no process" };
  const cwd = fg.cwd ?? "";
  return {
    data: {
      session: session.label,
      window: window.label ?? "",
      program: classify(fg.name, fg.argv0),
      process: fg.name ?? "",
      cwd,
      project: project(cwd),
    },
  };
}

export type Space = { session: string; window: string; window_id: string; agent: string; state: string; cwd: string; project: string };

// Every tab on the local Rex server that runs an agent, focused or not. unsure holds
// the sessions and tabs that could not be read this time, so the caller can leave
// what it knows about them alone instead of taking them for closed.
export async function spaces(): Promise<{ current: Map<string, { data: Space; sessionId: string }>; unsure: Set<string> }> {
  const current = new Map<string, { data: Space; sessionId: string }>();
  const unsure = new Set<string>();
  const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
  await Promise.all(sessions.map(async (s) => {
    let view: any;
    try {
      view = await rex("api", "call", "session.view", JSON.stringify({ session_id: s.session_id }));
    } catch {
      unsure.add(s.session_id); // closed since the list, or Rex too slow
      return;
    }
    await Promise.all((view.windows ?? []).map(async (w: any) => {
      try {
        const blocks = (w.layers ?? []).flatMap((l: any) => l.blocks ?? [])
          .filter((b: any) => b.creator_name === "com.superlogical.terminal");
        const panes = await Promise.all(blocks.map(async (b: any) => {
          const call = (method: string) => rex("api", "call", "block.method",
            JSON.stringify({ session_id: s.session_id, block_id: b.block_id, method }));
          const [status, proc] = await Promise.all([call("program_status"), call("process")]);
          const fg = proc?.foreground ?? proc?.child;
          const agent = paneAgent(status?.records, classify(fg?.name, fg?.argv0));
          return agent && { ...agent, cwd: fg?.cwd ?? "" };
        }));
        const agentPanes = panes.filter(Boolean) as { agent: string; state: string; cwd: string }[];
        const state = spaceState(agentPanes);
        if (!state) return;
        const cwd = agentPanes.find((p) => p.cwd)?.cwd ?? "";
        current.set(w.window_id, {
          sessionId: s.session_id,
          data: { session: s.label, window: w.label ?? "", window_id: w.window_id, ...state, cwd, project: project(cwd) },
        });
      } catch {
        unsure.add(w.window_id);
      }
    }));
  }));
  return { current, unsure };
}

// One writer per bucket: two watchers would each record every tab, doubling the totals.
function takeLock(): boolean {
  const path = `/tmp/aw-watcher-rex-${process.getuid?.() ?? 0}-${SPACES_BUCKET.replace(/[^\w.-]/g, "_")}.pid`;
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (pid && pid !== process.pid) {
      process.kill(pid, 0); // throws if that process is gone
      return false;
    }
  } catch {}
  writeFileSync(path, String(process.pid));
  return true;
}

// Many tabs are open at once, which heartbeats (one running event per bucket) cannot
// record. So each tab's time is kept in memory and written as plain, finished events:
// when its state, label or directory changes, when it closes, and every SEGMENT_MS
// while it stays the same. Nothing is rewritten in place, which works the same on
// every ActivityWatch server, and no event is long enough to fall out of a range query.
const SEGMENT_MS = 10 * 60_000;
type Segment = { start: number; seen: number; data: Space; sessionId: string };

async function spacesLoop(dry: boolean, note: (msg: string) => void) {
  const path = `/buckets/${encodeURIComponent(SPACES_BUCKET)}`;
  let bucketReady = false;
  const open = new Map<string, Segment>();
  const write = (e: Segment, end: number) => aw(`${path}/events`, {
    method: "POST",
    body: JSON.stringify([{ timestamp: new Date(e.start).toISOString(), duration: (end - e.start) / 1000, data: e.data }]),
  });
  // On stop (launchd, Ctrl-C), write what each tab has so far.
  const stop = async () => {
    await Promise.all([...open.values()].filter((e) => e.seen > e.start).map((e) => write(e, e.seen).catch(() => {})));
    process.exit(0);
  };
  if (!dry) for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, stop);

  while (true) {
    const now = Date.now();
    try {
      const { current, unsure } = await spaces();
      if (dry) console.log(JSON.stringify({ timestamp: new Date(now).toISOString(), bucket: SPACES_BUCKET, spaces: [...current.values()].map((c) => c.data) }));
      else {
        if (!bucketReady) {
          await aw(path, { method: "POST", body: JSON.stringify({ client: "aw-watcher-rex", type: SPACES_TYPE, hostname: config.hostname }) });
          bucketReady = true;
        }
        for (const [key, e] of open) {
          if (unsure.has(key) || unsure.has(e.sessionId)) continue; // could not look; the gap rule below covers a long outage
          const seen = current.get(key);
          // A gap of more than a few passes (sleep, an outage) or a clock step back ends the segment where it was last seen.
          const continuous = now >= e.seen && now - e.seen <= spacesPoll * 3000;
          if (seen && continuous && JSON.stringify(seen.data) === JSON.stringify(e.data)) {
            e.seen = now;
            if (now - e.start >= SEGMENT_MS) { await write(e, now); e.start = now; }
            continue;
          }
          // Changed: carry the old segment up to now, so states join without a gap.
          // Closed, or after a gap: end it where it was last seen.
          const end = seen && continuous ? now : e.seen;
          if (end > e.start) await write(e, end);
          open.delete(key);
        }
        for (const [key, { data, sessionId }] of current) {
          if (!open.has(key)) open.set(key, { start: now, seen: now, data, sessionId });
        }
      }
      note("");
    } catch (err) {
      // Segments stay in memory; whatever failed to write is written on a later pass.
      note(`spaces: ${(err as Error).message}`);
      bucketReady = false;
    }
    await Bun.sleep(Math.max(0, spacesPoll * 1000 - (Date.now() - now)));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log("usage: aw-watcher-rex [--once] [--dry-run] [--no-spaces] [--session LABEL|ID]\n" +
      "  --once         look once, print the focus event and the agent spaces as JSON lines, send nothing\n" +
      "  --dry-run      keep polling and printing, send nothing\n" +
      "  --no-spaces    do not record agent spaces (open and working time of every agent tab)\n" +
      "  --session S    track session S whether or not Rex is in front (for testing); turns off agent spaces");
    return;
  }
  const known = new Set(["--once", "--dry-run", "--session", "--no-spaces", "-h", "--help"]);
  const unknown = args.filter((a, j) => a.startsWith("-") && !known.has(a) && args[j - 1] !== "--session");
  if (unknown.length) {
    console.error(`aw-watcher-rex: unknown option ${unknown.join(" ")} (see --help)`);
    process.exit(2);
  }
  const once = args.includes("--once");
  const dry = once || args.includes("--dry-run");
  const i = args.indexOf("--session");
  const forceSession = i >= 0 ? args[i + 1] : undefined;
  if (i >= 0 && (!forceSession || forceSession.startsWith("-"))) {
    console.error("aw-watcher-rex: --session needs a session label or ID");
    process.exit(2);
  }
  const withSpaces = !args.includes("--no-spaces") && !forceSession;

  if (once) {
    // Focus line first, then spaces; exit 1 if either failed.
    let ok = true;
    const timestamp = new Date().toISOString();
    try {
      const { data, skip } = await poll(forceSession);
      console.log(JSON.stringify(data ? { timestamp, bucket: BUCKET, data } : { timestamp, skip }));
    } catch (e) { console.error(`aw-watcher-rex: ${(e as Error).message}`); ok = false; }
    if (withSpaces) {
      try {
        const { current } = await spaces();
        console.log(JSON.stringify({ timestamp, bucket: SPACES_BUCKET, spaces: [...current.values()].map((c) => c.data) }));
      } catch (e) { console.error(`aw-watcher-rex: spaces: ${(e as Error).message}`); ok = false; }
    }
    process.exit(ok ? 0 : 1);
  }

  if (!dry && !takeLock()) {
    console.error("aw-watcher-rex: another aw-watcher-rex is already running for this bucket; stop it first, or use --dry-run");
    process.exit(1);
  }
  if (!dry) console.error(`aw-watcher-rex: sending to ${BUCKET} every ${config.poll}s` +
    (withSpaces ? ` and ${SPACES_BUCKET} every ${spacesPoll}s` : ""));
  // Log each error or unusual skip once while it repeats, so a stopped Rex or
  // ActivityWatch, or a window watcher without titles, shows up without filling the log.
  const noter = () => {
    let last = "";
    return (msg: string) => {
      if (msg && msg !== last) console.error(`aw-watcher-rex: ${msg}`);
      last = msg;
    };
  };
  if (withSpaces) void spacesLoop(dry, noter());

  const heartbeat = (timestamp: string, data: Activity, pulsetime: number) =>
    aw(`/buckets/${encodeURIComponent(BUCKET)}/heartbeat?pulsetime=${pulsetime}`, {
      method: "POST",
      body: JSON.stringify({ timestamp, duration: 0, data }),
    });

  let bucketReady = false;
  let last: Activity | null = null; // what the previous poll sent; null after a skip or an error
  let lastAt = 0;
  const note = noter();
  while (true) {
    const started = Date.now();
    const timestamp = new Date(started).toISOString();
    try {
      const { data, skip } = await poll(forceSession);
      if (dry) console.log(JSON.stringify(data ? { timestamp, bucket: BUCKET, data } : { timestamp, skip }));
      else {
        if (data && !bucketReady) {
          await aw(`/buckets/${encodeURIComponent(BUCKET)}`, {
            method: "POST",
            body: JSON.stringify({ client: "aw-watcher-rex", type: EVENT_TYPE, hostname: config.hostname }),
          });
          bucketReady = true;
        }
        if (data) {
          // Merge with the previous event only if it was sent within pulsetime (no sleep or slow poll since).
          const recent = last && started - lastAt <= config.pulsetime * 1000;
          // On a switch, carry the previous event up to now so no time falls between the two.
          if (recent && JSON.stringify(last) !== JSON.stringify(data)) await heartbeat(timestamp, last!, config.pulsetime);
          // After a skip or a gap, start a new event rather than merge across the time spent elsewhere.
          await heartbeat(timestamp, data, recent ? config.pulsetime : 0);
        }
      }
      last = data ?? null;
      lastAt = started;
      // Another app in front is normal; other skips (no session, no titles) are worth one log line.
      note(skip && !skip.startsWith("frontmost app") ? skip : "");
    } catch (e) {
      note((e as Error).message);
      last = null;
      bucketReady = false; // re-create the bucket next time, in case it was deleted
      windowBucket = null;
    }
    // Hold the cadence: polling time comes out of the interval, not on top of it.
    await Bun.sleep(Math.max(0, config.poll * 1000 - (Date.now() - started)));
  }
}

if (import.meta.main) await main();

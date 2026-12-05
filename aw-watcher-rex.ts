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
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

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
  [/^gemini$/, "Gemini"],
  [/^opencode$/, "OpenCode"],
  [/^aider$/, "Aider"],
  [/^goose$/, "Goose"],
  [/^copilot$/, "Copilot"],
  [/^amp$/, "Amp"],
  [/^cursor-agent$/, "Cursor"],
  [/^crush$/, "Crush"],
  [/^qwen$/, "Qwen"],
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

// Programs from the table above that count as coding agents.
export const AGENTS = new Set(["Claude", "Codex", "Gemini", "OpenCode", "Aider", "Goose", "Copilot", "Amp", "Cursor", "Crush", "Qwen"]);
// An agent that reports no status counts as working while its process uses at least
// this share of one CPU over a pass. Measured: working agents 4 to 8%, idle ones under 2%.
const busyCpu = seconds("AW_REX_BUSY_CPU", 2.5);
// Most telling first: a tab with one pane working and one done is working.
const STATE_ORDER = ["working", "running", "blocked", "error", "idle", "done", "exited"];
const rank = (state: string) => { const i = STATE_ORDER.indexOf(state); return i < 0 ? STATE_ORDER.length : i; };

// What a pane's agent is doing, from Rex's program_status records (agents such as
// Claude Code report working, blocked or done) and its foreground program.
// null when the pane has never run an agent.
// busy: whether the agent's process used CPU since the last pass (undefined: not known yet).
export function paneAgent(records: any[] | null | undefined, program: string, busy?: boolean): { agent: string; state: string } | null {
  const app = (r: any): string => r?.effective_app || r?.app || "";
  const best = (rs: any[]) => [...rs].sort((a, b) => rank(a.state) - rank(b.state))[0];
  const reported = (records ?? []).filter(app);
  const prog = program.toLowerCase();
  // Reports from the agent in front ("claude-code" for Claude) count; others are leftovers.
  const mine = prog ? reported.filter((r) => app(r).startsWith(prog)) : [];
  if (mine.length) { const r = best(mine); return { agent: app(r), state: r.state || "unknown" }; }
  // A known agent in front that reports nothing: working while it uses CPU.
  if (AGENTS.has(program)) return { agent: prog, state: busy ? "working" : "idle" };
  // A status record outlives its agent: with no reporting agent in front, it has exited,
  // whatever its last report said (even "working").
  if (reported.length) return { agent: app(best(reported)), state: "exited" };
  return null;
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

// CPU seconds each agent process had used at the previous pass, to tell working from idle.
const cpuSeen = new Map<number, { cpu: number; at: number }>();
function cpuSeconds(t: string): number {
  return t.split(":").reduce((sum, part) => sum * 60 + Number(part), 0); // ps prints [[H:]M]M:SS.ss
}
async function busyPids(pids: number[]): Promise<Set<number>> {
  const busy = new Set<number>();
  if (!pids.length) return busy;
  const now = Date.now();
  const proc = Bun.spawn(["ps", "-o", "pid=,time=", "-p", pids.join(",")], { stdout: "pipe", timeout: TIMEOUT_MS });
  const out = await new Response(proc.stdout).text();
  for (const line of out.trim().split("\n")) {
    const [pid, time] = line.trim().split(/\s+/);
    if (!pid || !time) continue;
    const cpu = cpuSeconds(time), prev = cpuSeen.get(Number(pid));
    if (prev && now > prev.at && ((cpu - prev.cpu) * 1000) / (now - prev.at) * 100 >= busyCpu) busy.add(Number(pid));
    cpuSeen.set(Number(pid), { cpu, at: now });
  }
  for (const pid of cpuSeen.keys()) if (!pids.includes(pid)) cpuSeen.delete(pid);
  return busy;
}

// Every tab on the local Rex server that runs an agent, focused or not. unsure holds
// the sessions and tabs that could not be read this time, so the caller can leave
// what it knows about them alone instead of taking them for closed.
export async function spaces(): Promise<{ current: Map<string, { data: Space; sessionId: string }>; unsure: Set<string> }> {
  const current = new Map<string, { data: Space; sessionId: string }>();
  const unsure = new Set<string>();
  const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
  // First read every agent pane, then sample CPU once for those that report no status.
  const tabs: { s: Session; w: any; panes: { records: any; program: string; pid?: number; cwd: string }[] }[] = [];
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
          return { records: status?.records, program: classify(fg?.name, fg?.argv0), pid: fg?.pid, cwd: fg?.cwd ?? "" };
        }));
        tabs.push({ s, w, panes });
      } catch {
        unsure.add(w.window_id);
      }
    }));
  }));
  // One ps call for every agent process; only agents without a status report use the result.
  const busy = await busyPids(tabs.flatMap((t) => t.panes).filter((p) => AGENTS.has(p.program) && p.pid).map((p) => p.pid!));
  for (const { s, w, panes } of tabs) {
    const agentPanes = panes
      .map((p) => { const a = paneAgent(p.records, p.program, p.pid ? busy.has(p.pid) : false); return a && { ...a, cwd: p.cwd }; })
      .filter(Boolean) as { agent: string; state: string; cwd: string }[];
    const state = spaceState(agentPanes);
    if (!state) continue;
    const cwd = agentPanes.find((p) => p.cwd)?.cwd ?? "";
    current.set(w.window_id, {
      sessionId: s.session_id,
      data: { session: s.label, window: w.label ?? "", window_id: w.window_id, ...state, cwd, project: project(cwd) },
    });
  }
  return { current, unsure };
}

// One writer per spaces bucket: two watchers would each record every tab, doubling
// the totals. The lock file is created atomically; one left by a process that is
// gone, or that is not aw-watcher-rex (its pid was reused), is taken over.
function takeLock(): (() => void) | null {
  const path = `/tmp/aw-watcher-rex-${process.getuid?.() ?? 0}-${SPACES_BUCKET.replace(/[^\w.-]/g, "_")}.pid`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => { try { if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path); } catch {} };
    } catch {
      const pid = Number((() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })());
      const holder = pid ? Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)]).stdout.toString() : "";
      if (holder.includes("aw-watcher-rex")) return null;
      try { unlinkSync(path); } catch {}
    }
  }
  return null;
}

// Many tabs are open at once, which heartbeats (one running event per bucket) cannot
// record. So each tab's current stretch is kept in memory, and finished stretches go
// to a queue of plain events: when the tab's state, label or directory changes, when
// it closes, every SEGMENT_MS while it stays the same, and when the watcher stops.
// Each pass first updates the picture from Rex, then writes the queue; an event leaves
// the queue only once ActivityWatch has taken it, so an outage delays writes but loses
// nothing that was seen. Nothing is rewritten in place, which works the same on every
// ActivityWatch server, and no event is long enough to fall out of a range query.
const SEGMENT_MS = 10 * 60_000;
type Segment = { start: number; seen: number; data: Space; sessionId: string };
type Finished = { start: number; end: number; data: Space; tried?: boolean };

// Applies one look at Rex (null if Rex could not be read) to the open stretches at time
// now, and returns the stretches that finished. Exported for the tests.
export function advance(
  open: Map<string, Segment>,
  scan: { current: Map<string, { data: Space; sessionId: string }>; unsure: Set<string> } | null,
  now: number,
  gapMs: number,
): Finished[] {
  const done: Finished[] = [];
  const finish = (e: Segment, end: number) => { if (end > e.start) done.push({ start: e.start, end, data: e.data }); };
  for (const [key, e] of open) {
    // The clock stepped back: wait until it passes what was already recorded.
    if (now < e.seen) continue;
    const gap = now - e.seen > gapMs;
    // Rex unreadable, or this tab or its session: leave it, unless it has been too long.
    if (!scan || scan.unsure.has(key) || scan.unsure.has(e.sessionId)) {
      if (gap) { finish(e, e.seen); open.delete(key); }
      continue;
    }
    const seen = scan.current.get(key);
    if (seen && !gap && JSON.stringify(seen.data) === JSON.stringify(e.data)) {
      e.seen = now;
      if (now - e.start >= SEGMENT_MS) { finish(e, now); e.start = now; }
      continue;
    }
    // Changed: carry the old stretch up to now, so states join without a gap.
    // Closed, or after a gap (sleep, an outage): end it where it was last seen.
    finish(e, seen && !gap ? now : e.seen);
    open.delete(key);
  }
  for (const [key, { data, sessionId }] of scan?.current ?? []) {
    if (!open.has(key) && !scan!.unsure.has(key)) open.set(key, { start: now, seen: now, data, sessionId });
  }
  return done;
}

async function spacesLoop(dry: boolean, note: (msg: string) => void, release: () => void) {
  const path = `/buckets/${encodeURIComponent(SPACES_BUCKET)}`;
  let bucketReady = false;
  const open = new Map<string, Segment>();
  const queue: Finished[] = [];
  const same = (a: any, b: Finished) => Date.parse(a.timestamp) === b.start && Math.abs(a.duration * 1000 - (b.end - b.start)) < 1 &&
    JSON.stringify(a.data) === JSON.stringify(b.data);
  const flush = async () => {
    if (!queue.length) return;
    if (!bucketReady) {
      await aw(path, { method: "POST", body: JSON.stringify({ client: "aw-watcher-rex", type: SPACES_TYPE, hostname: config.hostname }) });
      bucketReady = true;
    }
    while (queue.length) {
      const f = queue[0];
      // A write that failed may still have been stored (the reply was lost); check before writing it again.
      const stored = f.tried && (await aw(`${path}/events?start=${new Date(f.start).toISOString()}&end=${new Date(f.end).toISOString()}`))
        .some((ev: any) => same(ev, f));
      if (!stored) {
        f.tried = true;
        await aw(`${path}/events`, {
          method: "POST",
          body: JSON.stringify([{ timestamp: new Date(f.start).toISOString(), duration: (f.end - f.start) / 1000, data: f.data }]),
        });
      }
      queue.shift();
    }
  };

  let stopping = false;
  let pass: Promise<void> = Promise.resolve();
  // On stop (launchd, Ctrl-C, a closed terminal): let the pass in progress finish,
  // then write what each tab has so far, once.
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await pass;
    for (const e of open.values()) if (e.seen > e.start) queue.push({ start: e.start, end: e.seen, data: e.data });
    let code = 0;
    try { await flush(); } catch (err) {
      console.error(`aw-watcher-rex: spaces: could not write ${queue.length} stretch(es) on exit: ${(err as Error).message}`);
      code = 1;
    }
    release();
    process.exit(code);
  };
  if (!dry) for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, stop);

  while (!stopping) {
    const now = Date.now();
    pass = (async () => {
      let scan = null;
      try {
        scan = await spaces();
      } catch (err) {
        note(`spaces: ${(err as Error).message}`);
      }
      if (dry) {
        if (scan) console.log(JSON.stringify({ timestamp: new Date(now).toISOString(), bucket: SPACES_BUCKET, spaces: [...scan.current.values()].map((c) => c.data) }));
        return;
      }
      if (stopping) return;
      queue.push(...advance(open, scan, now, spacesPoll * 3000));
      try {
        await flush();
        if (scan) note("");
      } catch (err) {
        note(`spaces: ${(err as Error).message}`);
        bucketReady = false;
      }
    })();
    await pass;
    if (!stopping) await Bun.sleep(Math.max(0, spacesPoll * 1000 - (Date.now() - now)));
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

  const release = !dry && withSpaces ? takeLock() : () => {};
  if (!release) {
    console.error(`aw-watcher-rex: another aw-watcher-rex is already writing to ${SPACES_BUCKET}; stop it first, or use --dry-run`);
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
  if (withSpaces) void spacesLoop(dry, noter(), release);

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

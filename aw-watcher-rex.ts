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
import { existsSync } from "node:fs";

const env = process.env;
function seconds(name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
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

// More names to try (such as the script an interpreter runs) come after argv0. The table
// is the outer loop, so an agent run by node or python is the agent, not the interpreter.
export function classify(name?: string | null, argv0?: string | null, ...more: (string | undefined)[]): string {
  const clean = (s?: string | null) => (s ? basename(s).toLowerCase().replace(/\.(exe|js|mjs|cjs|ts|mts|py)$/, "") : "");
  const candidates = [name, argv0, ...more].map(clean).filter(Boolean);
  for (const [re, program] of PROGRAMS) if (candidates.some((c) => re.test(c))) return program;
  return name ?? "";
}

// Programs that run an agent's script: their command line names the agent.
export const INTERPRETERS = /^(node|nodejs|bun|deno|python[\d.]*)$/;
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
  // A status record outlives its agent: with a shell (or nothing) in front, the agent has exited.
  const leftover = () => { const r = best(reported); return { agent: app(r), state: "exited" }; };
  if (!program || program === "Shell") return reported.length ? leftover() : null;
  // Reports from the agent in front count: "claude-code" for Claude, not "codex" for "code".
  // Only known agents take a longer name: "git-agent" is not git.
  const ours = (a: string) => { const l = a.toLowerCase(); return l === prog || (AGENTS.has(program) && l.startsWith(prog) && /^[-_. ]/.test(l.slice(prog.length))); };
  const mine = prog ? reported.filter((r) => ours(app(r))) : [];
  if (mine.length) { const r = best(mine); return { agent: app(r), state: r.state || "unknown" }; }
  // A known agent in front that reports nothing (or left another agent's report): working while it uses CPU.
  if (AGENTS.has(program)) return { agent: prog, state: busy ? "working" : "idle" };
  if (!reported.length) return null;
  // With an interpreter in front, it may be an agent this watcher does not know by name
  // (such as one run by node), so its report stands. Any other program means it has exited.
  if (!INTERPRETERS.test(prog)) return leftover();
  const r = best(reported);
  return { agent: app(r), state: r.state || "unknown" };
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

// The process table, read once per pass: command lines tell agents run by an
// interpreter (node .../codex.js), and CPU time of a process and its children tells
// working from idle for agents that report nothing.
type Proc = { ppid: number; cpu: number; command: string };
function cpuSeconds(t: string): number {
  const [days, clock] = t.includes("-") ? t.split("-") : ["0", t]; // ps prints [[D-]H:]M:SS.ss
  return Number(days) * 86400 + clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}
async function processTable(): Promise<Map<number, Proc>> {
  const proc = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,time=,command="], { stdout: "pipe", timeout: TIMEOUT_MS });
  const table = new Map<number, Proc>();
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error(`ps failed (${proc.signalCode ?? proc.exitCode})`);
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), cpu: cpuSeconds(m[3]), command: m[4] });
  }
  return table;
}
// The script an interpreter runs (node .../codex.js, bun run x.js, python -m aider): the
// first word after the interpreter that is not an option, an option's value or a subcommand.
// Options that take a separate value, and the subcommands to skip, per interpreter.
const VALUE_OPTIONS: Record<string, string[]> = {
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions"],
  bun: ["-r", "--require", "--import", "--preload", "--cwd", "-c", "--config"],
  deno: ["-c", "--config", "--import-map"],
  python: ["-W", "-X"],
};
export function scriptWord(command = "", argv0 = ""): string | undefined {
  // argv0 may hold spaces (".../Application Support/.../node"); else the first word is it.
  const own = argv0 && (command === argv0 || command.startsWith(argv0 + " "));
  const exe = own ? argv0 : command.split(/\s+/)[0];
  const kind = basename(exe).toLowerCase().replace(/^(python|nodejs).*/, (m, k) => (k === "nodejs" ? "node" : k));
  const takesValue = VALUE_OPTIONS[kind] ?? [];
  let sub = kind === "bun" || kind === "deno"; // bun run x.js, deno run x.ts
  const words = command.slice(exe.length).split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (takesValue.includes(w)) { i++; continue; }
    if (w.startsWith("-")) continue;
    if (sub && ["run", "x", "exec"].includes(w)) { sub = false; continue; }
    return w;
  }
}
// A process and all its descendants (an agent's tools, or the native binary a launcher starts).
function tree(table: Map<number, Proc>, pid: number): number[] {
  const kids = new Map<number, number[]>();
  for (const [p, { ppid }] of table) kids.set(ppid, [...(kids.get(ppid) ?? []), p]);
  const all: number[] = [];
  for (const stack = [pid]; stack.length;) { const p = stack.pop()!; all.push(p); stack.push(...(kids.get(p) ?? [])); }
  return all;
}
// CPU of every process at the previous pass, and when that was. Each process counts
// what it used since then (all of it if new), so a tool that exits does not take the CPU
// it used out of the agent's total. Tools that start and end between two passes are not seen.
let cpuBefore = new Map<number, number>();
let cpuBeforeAt = 0;
export function busySince(table: Map<number, Proc>, pid: number, now: number, before = cpuBefore, beforeAt = cpuBeforeAt): boolean {
  if (!before.has(pid) || now <= beforeAt) return false; // first sight of the agent
  let used = 0;
  for (const p of tree(table, pid)) {
    const cpu = table.get(p)?.cpu ?? 0, was = before.get(p);
    used += was === undefined ? cpu : Math.max(0, cpu - was);
  }
  return (used * 1000) / (now - beforeAt) * 100 >= busyCpu;
}

// Every tab on the local Rex server that runs an agent, focused or not. unsure holds
// the sessions and tabs that could not be read this time, so the caller can leave
// what it knows about them alone instead of taking them for closed.
export async function spaces(): Promise<{ current: Map<string, { data: Space; sessionId: string }>; unsure: Set<string> }> {
  const current = new Map<string, { data: Space; sessionId: string }>();
  const unsure = new Set<string>();
  const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
  // First read every agent pane, then sample CPU once for those that report no status.
  const tabs: { s: Session; w: any; panes: { records: any; fg: any; cwd: string }[] }[] = [];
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
          return { records: status?.records, fg, cwd: fg?.cwd ?? "" };
        }));
        tabs.push({ s, w, panes });
      } catch {
        unsure.add(w.window_id);
      }
    }));
  }));
  const table = await processTable();
  const now = Date.now();
  for (const { s, w, panes } of tabs) {
    const agentPanes = panes
      .map((p) => {
        const pid = p.fg?.pid;
        const interp = [p.fg?.name, p.fg?.argv0].some((n) => n && INTERPRETERS.test(basename(n).toLowerCase()));
        const script = interp ? scriptWord(table.get(pid)?.command, p.fg?.argv0) : undefined;
        const program = classify(p.fg?.name, p.fg?.argv0, ...(script ? [script] : []));
        const a = paneAgent(p.records, program, AGENTS.has(program) && pid ? busySince(table, pid, now) : false);
        return a && { ...a, cwd: p.cwd };
      })
      .filter(Boolean) as { agent: string; state: string; cwd: string }[];
    const state = spaceState(agentPanes);
    if (!state) continue;
    const cwd = agentPanes.find((p) => p.cwd)?.cwd ?? "";
    current.set(w.window_id, {
      sessionId: s.session_id,
      data: { session: s.label, window: w.label ?? "", window_id: w.window_id, ...state, cwd, project: project(cwd) },
    });
  }
  cpuBefore = new Map([...table].map(([p, { cpu }]) => [p, cpu]));
  cpuBeforeAt = now;
  return { current, unsure };
}

// One writer per spaces bucket: two watchers would each record every tab, doubling
// the totals. The lock is a localhost port derived from the bucket name, held by the
// kernel: taking it is atomic, and it is released whenever the process ends, however.
// The range sits below macOS's ephemeral ports (49152 and up).
let lockHash = 0;
for (const c of SPACES_BUCKET) lockHash = (lockHash * 31 + c.charCodeAt(0)) >>> 0;
const LOCK_PORT = 40000 + (lockHash % 9000);
function takeLock(): (() => void) | null {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port: LOCK_PORT, socket: { data() {} } });
    return () => server.stop(true);
  } catch (err) {
    if ((err as any)?.code === "EADDRINUSE") return null;
    throw new Error(`could not take the lock on 127.0.0.1:${LOCK_PORT}: ${(err as Error).message}`);
  }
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

async function spacesLoop(dry: boolean, note: (msg: string) => void, noteWrite: (msg: string) => void, release: () => void) {
  const path = `/buckets/${encodeURIComponent(SPACES_BUCKET)}`;
  let bucketReady = false;
  const open = new Map<string, Segment>();
  const queue: Finished[] = [];
  // Field by field: servers may return the data's keys in another order.
  const same = (a: any, b: Finished) => Date.parse(a.timestamp) === b.start && Math.abs(a.duration * 1000 - (b.end - b.start)) < 1 &&
    Object.keys(b.data).length === Object.keys(a.data ?? {}).length &&
    Object.entries(b.data).every(([k, v]) => a.data?.[k] === v);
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
  let writing: Promise<void> | null = null;
  // On stop (launchd, Ctrl-C, a closed terminal): let the pass in progress finish,
  // then write what each tab has so far, once.
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await pass;
    await writing;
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
      // Applied even when stopping: the scan finished, and stop() writes the result.
      queue.push(...advance(open, scan, now, spacesPoll * 3000));
      if (scan) note("");
      // Writing runs beside the scans, so slow writes never delay the next look at Rex.
      if (!stopping && !writing) writing = flush().then(() => noteWrite("")).catch((err) => {
        noteWrite(`spaces: ${(err as Error).message}`);
        bucketReady = false;
      }).finally(() => { writing = null; });
    })();
    await pass;
    if (!stopping) await Bun.sleep(Math.max(0, spacesPoll * 1000 - (Date.now() - now)));
  }
}

// ---------- Phone time, through Collie ----------
// Collie (https://colliepwa.dev) serves Rex panes to a phone. While the phone shows a
// pane, Collie stamps that pane's seenAt in its activity file every few seconds, so
// the freshest stamp is the pane the phone has open. Each stamp becomes a heartbeat
// at that time; stamps of one tab less than AW_REX_COLLIE_FRESH apart join up.
const COLLIE_ACTIVITY = env.AW_REX_COLLIE ?? join(homedir(), ".local/state/collie/activity.json");
const REMOTE_BUCKET = env.AW_REX_REMOTE_BUCKET ?? `aw-watcher-rex-remote_${config.hostname}`;
const REMOTE_TYPE = "app.terminal.remote";
const collieFresh = seconds("AW_REX_COLLIE_FRESH", 20);
type Remote = { session: string; window: string; window_id: string; project: string; cwd: string; client: string };

// The Rex pane a phone has open, and when it last said so; null if none is fresh.
// Exported for the tests.
// The pane already being recorded wins while it is still being stamped (its stamp moved
// on since keepAt), so two clients on different panes do not split each other's time into
// fragments. A pane that stopped being stamped (the phone moved on) does not.
export function viewedPane(activity: any, now: number, freshMs: number, keep?: string, keepAt = Infinity): { block: string; at: number } | null {
  let best: { block: string; at: number } | null = null;
  for (const panes of Object.values(activity ?? {})) {
    for (const [block, v] of Object.entries((panes ?? {}) as Record<string, any>)) {
      const at = Number(v?.seenAt);
      if (!block.startsWith("block:") || !Number.isFinite(at) || now - at > freshMs || at > now + 5000) continue;
      if (block === keep && at > keepAt) return { block, at };
      if (!best || at > best.at) best = { block, at };
    }
  }
  return best;
}

// Which session and tab hold each pane, from one look at every session. Looked at
// again when a pane is missing (at most every 10 s) or the labels are a minute old.
let paneIndex = new Map<string, { sessionId: string; session: string; window: string; window_id: string }>();
let indexedAt = 0;
const lastCwd = new Map<string, string>();
async function locate(block: string): Promise<Remote | null> {
  const age = Date.now() - indexedAt;
  if ((!paneIndex.has(block) && age > 10_000) || age > 60_000) {
    const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
    const index = new Map<string, { sessionId: string; session: string; window: string; window_id: string }>();
    await Promise.all(sessions.map(async (s) => {
      const view = await rex("api", "call", "session.view", JSON.stringify({ session_id: s.session_id })).catch(() => null);
      // Rex could not show it this time: keep what was known about its panes.
      if (!view) for (const [b, where] of paneIndex) if (where.sessionId === s.session_id) index.set(b, where);
      for (const w of view?.windows ?? []) for (const l of w.layers ?? []) for (const b of l.blocks ?? []) {
        index.set(b.block_id, { sessionId: s.session_id, session: s.label, window: w.label ?? "", window_id: w.window_id });
      }
    }));
    paneIndex = index;
    indexedAt = Date.now();
  }
  const where = paneIndex.get(block);
  if (!where) return null; // a pane of another multiplexer, or one closed since
  const proc = await rex("api", "call", "block.method", JSON.stringify({ session_id: where.sessionId, block_id: block, method: "process" })).catch(() => null);
  // A failed call keeps the last directory known, so one slow reply does not split the stretch.
  const cwd = (proc?.foreground ?? proc?.child)?.cwd ?? lastCwd.get(block) ?? "";
  lastCwd.set(block, cwd);
  return { session: where.session, window: where.window, window_id: where.window_id, project: project(cwd), cwd, client: "collie" };
}

async function readCollie(): Promise<any> {
  try { return JSON.parse(await Bun.file(COLLIE_ACTIVITY).text()); } catch { return null; } // missing, or caught mid-write
}

async function remoteLoop(dry: boolean, note: (msg: string) => void) {
  const path = `/buckets/${encodeURIComponent(REMOTE_BUCKET)}`;
  let ready = false;
  let lastAt = 0;
  let lastBlock: string | undefined;
  // Four looks per freshness window, whatever AW_REX_POLL is, so stamps of one tab
  // always land close enough together to join up.
  const every = Math.max(1, collieFresh / 4) * 1000;
  while (true) {
    const started = Date.now();
    try {
      const seen = viewedPane(await readCollie(), started, collieFresh * 1000, lastBlock, lastAt);
      if (seen && seen.at > lastAt) {
        const data = await locate(seen.block);
        // Not found yet (the index is refreshed at most every 10 s): try the stamp again next time.
        if (data) {
          const timestamp = new Date(seen.at).toISOString();
          if (dry) console.log(JSON.stringify({ timestamp, bucket: REMOTE_BUCKET, data }));
          else {
            if (!ready) {
              await aw(path, { method: "POST", body: JSON.stringify({ client: "aw-watcher-rex", type: REMOTE_TYPE, hostname: config.hostname }) });
              ready = true;
            }
            await aw(`${path}/heartbeat?pulsetime=${collieFresh}`, { method: "POST", body: JSON.stringify({ timestamp, duration: 0, data }) });
          }
          // Only once sent, so a failed write is tried again while the stamp is fresh.
          lastAt = seen.at;
          lastBlock = seen.block;
        }
      }
      note("");
    } catch (err) {
      note(`phone: ${(err as Error).message}`);
      ready = false;
    }
    await Bun.sleep(Math.max(0, every - (Date.now() - started)));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log("usage: aw-watcher-rex [--once] [--dry-run] [--no-spaces] [--no-collie] [--session LABEL|ID]\n" +
      "  --once         look once, print the focus event and the agent spaces as JSON lines, send nothing\n" +
      "  --dry-run      keep polling and printing, send nothing\n" +
      "  --no-spaces    do not record agent spaces (open and working time of every agent tab)\n" +
      "  --no-collie    do not record the tab a phone has open in Collie\n" +
      "  --session S    track session S whether or not Rex is in front (for testing); turns off agent spaces");
    return;
  }
  const known = new Set(["--once", "--dry-run", "--session", "--no-spaces", "--no-collie", "-h", "--help"]);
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
  // Collie's file may appear after the watcher starts; until then each look finds nothing.
  const withCollie = !args.includes("--no-collie") && !forceSession;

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
    if (withCollie && existsSync(COLLIE_ACTIVITY)) {
      try {
        const seen = viewedPane(await readCollie(), Date.now(), collieFresh * 1000);
        const data = seen && (await locate(seen.block));
        console.log(JSON.stringify(data ? { timestamp: new Date(seen!.at).toISOString(), bucket: REMOTE_BUCKET, data } : { timestamp, bucket: REMOTE_BUCKET, skip: "no pane open on a phone" }));
      } catch (e) { console.error(`aw-watcher-rex: phone: ${(e as Error).message}`); ok = false; }
    }
    process.exit(ok ? 0 : 1);
  }

  // Only spaces need one writer: two watchers send the phone's same stamps, which merge.
  const release = !dry && withSpaces ? takeLock() : () => {};
  if (!release) {
    console.error(`aw-watcher-rex: 127.0.0.1:${LOCK_PORT}, the lock for ${SPACES_BUCKET}, is taken (another aw-watcher-rex, or set AW_REX_SPACES_BUCKET); stop it first, or use --dry-run`);
    process.exit(1);
  }
  if (!dry) console.error(`aw-watcher-rex: sending to ${BUCKET} every ${config.poll}s` +
    (withSpaces ? ` and ${SPACES_BUCKET} every ${spacesPoll}s` : "") + (withCollie ? `, and phone tabs from Collie (${COLLIE_ACTIVITY}) to ${REMOTE_BUCKET}` : ""));
  // Log each error or unusual skip once while it repeats, so a stopped Rex or
  // ActivityWatch, or a window watcher without titles, shows up without filling the log.
  const noter = () => {
    let last = "";
    return (msg: string) => {
      if (msg && msg !== last) console.error(`aw-watcher-rex: ${msg}`);
      last = msg;
    };
  };
  if (withSpaces) void spacesLoop(dry, noter(), noter(), release);
  if (withCollie) void remoteLoop(dry, noter());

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

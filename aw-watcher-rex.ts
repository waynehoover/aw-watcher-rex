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

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log("usage: aw-watcher-rex [--once] [--dry-run] [--session LABEL|ID]\n" +
      "  --once         poll once, print the event as JSON, send nothing\n" +
      "  --dry-run      keep polling, print each event as JSON, send nothing\n" +
      "  --session S    track session S whether or not Rex is in front (for testing)");
    return;
  }
  const known = new Set(["--once", "--dry-run", "--session", "-h", "--help"]);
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
  if (!dry) console.error(`aw-watcher-rex: sending to ${BUCKET} every ${config.poll}s`);

  const heartbeat = (timestamp: string, data: Activity, pulsetime: number) =>
    aw(`/buckets/${encodeURIComponent(BUCKET)}/heartbeat?pulsetime=${pulsetime}`, {
      method: "POST",
      body: JSON.stringify({ timestamp, duration: 0, data }),
    });

  let bucketReady = false;
  let last: Activity | null = null; // what the previous poll sent; null after a skip or an error
  let lastAt = 0;
  let lastNote = "";
  // Log each error or unusual skip once while it repeats, so a stopped Rex or
  // ActivityWatch, or a window watcher without titles, shows up without filling the log.
  const note = (msg: string) => {
    if (msg && (msg !== lastNote || once)) console.error(`aw-watcher-rex: ${msg}`);
    lastNote = msg;
  };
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
      if (once) process.exit(1);
    }
    if (once) return;
    // Hold the cadence: polling time comes out of the interval, not on top of it.
    await Bun.sleep(Math.max(0, config.poll * 1000 - (Date.now() - started)));
  }
}

if (import.meta.main) await main();

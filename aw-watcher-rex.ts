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

import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { existsSync } from "node:fs";

const env = process.env;
export const config = {
  server: (env.AW_SERVER ?? "http://localhost:5600").replace(/\/$/, ""),
  poll: Number(env.AW_REX_POLL ?? 5),
  pulsetime: Number(env.AW_REX_PULSETIME ?? Number(env.AW_REX_POLL ?? 5) + 5),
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

export function classify(name: string, argv0 = ""): string {
  const clean = (s: string) => basename(s).toLowerCase().replace(/\.exe$/, "");
  for (const candidate of [clean(name), clean(argv0)]) {
    for (const [re, program] of PROGRAMS) if (candidate && re.test(candidate)) return program;
  }
  return name;
}

type Session = { session_id: string; label: string };

// Finds the session whose label ends the window title. The longest label wins,
// so "a - b" beats "b" when both exist.
export function sessionFromTitle(title: string, sessions: Session[]): { session: Session; window: string } | null {
  let best: Session | null = null;
  for (const s of sessions) {
    if (title.endsWith(" - " + s.label) && (!best || s.label.length > best.label.length)) best = s;
  }
  if (!best) return null;
  return { session: best, window: title.slice(0, -(best.label.length + 3)) };
}

const gitRoots = new Map<string, string | null>();
export function project(cwd: string): string {
  if (!cwd) return "";
  if (!gitRoots.has(cwd)) {
    let dir = cwd, root: string | null = null;
    while (true) {
      if (existsSync(join(dir, ".git"))) { root = dir; break; }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    gitRoots.set(cwd, root);
  }
  return basename(gitRoots.get(cwd) ?? cwd);
}

async function rex(...args: string[]): Promise<any> {
  const proc = Bun.spawn([config.rex, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`rex ${args.join(" ")}: ${err.trim() || out.trim()}`);
  return JSON.parse(out);
}

async function aw(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(config.server + "/api/0" + path, {
    ...init,
    headers: { "Content-Type": "application/json" },
  });
  if (!res.ok && res.status !== 304) throw new Error(`AW ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 304 ? null : res.json().catch(() => null);
}

let windowBucket: string | null = null;
async function frontWindow(): Promise<{ app: string; title: string } | null> {
  if (!windowBucket) {
    const buckets = Object.values(await aw("/buckets/")) as any[];
    const windows = buckets.filter((b) => b.type === "currentwindow");
    windowBucket = (windows.find((b) => b.hostname === config.hostname) ?? windows[0])?.id ?? null;
    if (!windowBucket) throw new Error("no aw-watcher-window bucket found; is aw-watcher-window running?");
  }
  const [ev] = await aw(`/buckets/${encodeURIComponent(windowBucket)}/events?limit=1`);
  if (!ev) return null;
  // Ignore a stale event, such as one left over when the window watcher stopped.
  const end = Date.parse(ev.timestamp) + ev.duration * 1000;
  if (Date.now() - end > Math.max(30, config.poll * 3) * 1000) return null;
  return ev.data;
}

export type Activity = { session: string; window: string; program: string; process: string; cwd: string; project: string };

// One poll: what the focused Rex pane is running, or why there is nothing to send.
export async function poll(forceSession?: string): Promise<{ data?: Activity; skip?: string }> {
  const { sessions } = (await rex("session", "list", "--json")) as { sessions: Session[] };
  let session: Session | undefined;
  if (forceSession) {
    session = sessions.find((s) => s.label === forceSession || s.session_id === forceSession);
    if (!session) return { skip: `no session ${forceSession}` };
  } else {
    const win = await frontWindow();
    if (!win || win.app !== config.app) return { skip: `frontmost app is ${win?.app ?? "unknown"}` };
    session = sessionFromTitle(win.title, sessions)?.session;
    if (!session) return { skip: "Rex window title matches no session" };
  }
  const view = await rex("api", "call", "session.view", JSON.stringify({ session_id: session.session_id }));
  const window = view.windows.find((w: any) => w.window_id === view.active_window_id);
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
      process: fg.name,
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
  const once = args.includes("--once");
  const dry = once || args.includes("--dry-run");
  const i = args.indexOf("--session");
  const forceSession = i >= 0 ? args[i + 1] : undefined;

  if (!dry) {
    await aw(`/buckets/${encodeURIComponent(BUCKET)}`, {
      method: "POST",
      body: JSON.stringify({ client: "aw-watcher-rex", type: EVENT_TYPE, hostname: config.hostname }),
    });
    console.error(`aw-watcher-rex: sending to ${BUCKET} every ${config.poll}s`);
  }

  while (true) {
    const timestamp = new Date().toISOString();
    try {
      const { data, skip } = await poll(forceSession);
      if (dry) console.log(JSON.stringify(data ? { timestamp, bucket: BUCKET, data } : { timestamp, skip }));
      else if (data) {
        await aw(`/buckets/${encodeURIComponent(BUCKET)}/heartbeat?pulsetime=${config.pulsetime}`, {
          method: "POST",
          body: JSON.stringify({ timestamp, duration: 0, data }),
        });
      }
    } catch (e) {
      console.error(`aw-watcher-rex: ${(e as Error).message}`);
      windowBucket = null;
      if (once) process.exit(1);
    }
    if (once) return;
    await Bun.sleep(config.poll * 1000);
  }
}

if (import.meta.main) await main();

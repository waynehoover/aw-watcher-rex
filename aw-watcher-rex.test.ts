import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, busySince, viewedPane, classify, paneAgent, scriptWord, project, sessionsFromTitle, spaceState } from "./aw-watcher-rex";

test("classify maps process names to programs", () => {
  expect(classify("claude.exe")).toBe("Claude");
  expect(classify("claude")).toBe("Claude");
  expect(classify("codex")).toBe("Codex");
  expect(classify("Python")).toBe("Python");
  expect(classify("python3.13")).toBe("Python");
  expect(classify("ipython")).toBe("Python");
  expect(classify("zsh")).toBe("Shell");
  expect(classify("-bash")).toBe("Shell");
  expect(classify("fish")).toBe("Shell");
  expect(classify("node", "/opt/tools/bin/codex")).toBe("Codex");
  // An agent run by an interpreter, found from its command line.
  expect(classify("node", "node", "node", "/usr/lib/node_modules/@openai/codex/bin/codex.js")).toBe("Codex");
  expect(classify("python3.12", "/opt/homebrew/bin/aider")).toBe("Aider");
  expect(classify("htop")).toBe("htop");
  expect(classify("gemini")).toBe("Gemini");
  expect(classify("opencode")).toBe("OpenCode");
  expect(classify("claude", null)).toBe("Claude");
  expect(classify(null, null)).toBe("");
});

test("sessionsFromTitle lists every reading of the title, longest session label first", () => {
  const sessions = [
    { session_id: "s1", label: "api" },
    { session_id: "s2", label: "web - staging" },
    { session_id: "s3", label: "staging" },
    { session_id: "s4", label: "" },
  ];
  expect(sessionsFromTitle("server - api", sessions)).toEqual([{ session: sessions[0], window: "server" }]);
  expect(sessionsFromTitle("logs - web - staging", sessions)).toEqual([
    { session: sessions[1], window: "logs" },
    { session: sessions[2], window: "logs - web" },
  ]);
  expect(sessionsFromTitle("Settings", sessions)).toEqual([]);
  expect(sessionsFromTitle(undefined, sessions)).toEqual([]);
});

test("project is the git root name, else the cwd name", () => {
  const root = mkdtempSync(join(tmpdir(), "awr-"));
  const repo = join(root, "myrepo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  expect(project(join(repo, "src", "lib"))).toBe("myrepo");
  expect(project(root)).toBe(root.split("/").pop());
  expect(project("")).toBe("");
});

test("paneAgent reads Rex status records, checked against the program in front", () => {
  const rec = (state: string, app = "claude-code") => ({ state, app, effective_app: app });
  expect(paneAgent([rec("done"), rec("working")], "Claude")).toEqual({ agent: "claude-code", state: "working" });
  expect(paneAgent([rec("blocked")], "Claude")).toEqual({ agent: "claude-code", state: "blocked" });
  // The agent exited: its last report, even "working", no longer counts.
  expect(paneAgent([rec("working")], "Shell")).toEqual({ agent: "claude-code", state: "exited" });
  // An agent without a report of its own: working while it uses CPU, else idle.
  expect(paneAgent([rec("done")], "Codex", true)).toEqual({ agent: "codex", state: "working" });
  expect(paneAgent([], "Codex")).toEqual({ agent: "codex", state: "idle" });
  expect(paneAgent([], "Gemini", true)).toEqual({ agent: "gemini", state: "working" });
  expect(paneAgent(null, "Shell")).toBeNull();
  expect(paneAgent([{ state: "working" }], "Shell")).toBeNull();
  expect(paneAgent([{ state: "working", effective_app: "", app: "claude-code" }], "Claude")).toEqual({ agent: "claude-code", state: "working" });
  // A leftover report from another agent does not hide the one in front.
  expect(paneAgent([rec("working", "codex"), rec("blocked")], "Claude")).toEqual({ agent: "claude-code", state: "blocked" });
  // An agent outside the table that reports its own status, run by an interpreter.
  expect(paneAgent([rec("working", "my-agent")], "node")).toEqual({ agent: "my-agent", state: "working" });
  expect(paneAgent([rec("working", "OpenCode")], "OpenCode")).toEqual({ agent: "OpenCode", state: "working" });
  // A leftover report does not count for another program, or a shell whose name starts it.
  expect(paneAgent([rec("working", "codex")], "code")).toEqual({ agent: "codex", state: "exited" });
  expect(paneAgent([rec("working")], "Vim")).toEqual({ agent: "claude-code", state: "exited" });
  expect(paneAgent([rec("working", "shell-agent")], "Shell")).toEqual({ agent: "shell-agent", state: "exited" });
  expect(paneAgent([rec("working", "codex")], "Shell")).toEqual({ agent: "codex", state: "exited" });
  expect(paneAgent([rec("working", "git-agent")], "git")).toEqual({ agent: "git-agent", state: "exited" });
  expect(paneAgent([rec("working", "goose")], "")).toEqual({ agent: "goose", state: "exited" });
});

test("spaceState takes the busiest pane and lists every agent", () => {
  expect(spaceState([])).toBeNull();
  expect(spaceState([{ agent: "claude-code", state: "done" }, { agent: "codex", state: "working" }]))
    .toEqual({ agent: "claude-code,codex", state: "working" });
  expect(spaceState([{ agent: "claude-code", state: "done" }, { agent: "codex", state: "idle" }]))
    .toEqual({ agent: "claude-code,codex", state: "idle" });
});

test("advance turns looks at Rex into finished stretches", () => {
  const data = (state: string) => ({ session: "s", window: "w", window_id: "w1", agent: "claude-code", state, cwd: "", project: "" });
  const look = (state?: string, unsure: string[] = []) => ({
    current: new Map(state ? [["w1", { data: data(state), sessionId: "s1" }]] : []),
    unsure: new Set(unsure),
  });
  const open = new Map();
  const gap = 90_000;
  expect(advance(open, look("working"), 0, gap)).toEqual([]);
  expect(advance(open, look("working"), 30_000, gap)).toEqual([]);
  // A change ends the old stretch at the time of the look.
  expect(advance(open, look("done"), 60_000, gap)).toEqual([{ start: 0, end: 60_000, data: data("working") }]);
  // Rex unreadable for a short while: nothing ends.
  expect(advance(open, null, 90_000, gap)).toEqual([]);
  expect(advance(open, look(undefined, ["s1"]), 120_000, gap)).toEqual([]);
  // A clock step back is ignored.
  expect(advance(open, look("done"), 50_000, gap)).toEqual([]);
  expect(advance(open, look("done"), 150_000, gap)).toEqual([]);
  // Closed: ends where it was last seen.
  expect(advance(open, look(), 180_000, gap)).toEqual([{ start: 60_000, end: 150_000, data: data("done") }]);
  expect(open.size).toBe(0);
  // Unchanged for 10 minutes: a finished segment, and the stretch goes on.
  advance(open, look("working"), 0, gap);
  let out: any[] = [];
  for (let t = 30_000; t <= 600_000; t += 30_000) out = out.concat(advance(open, look("working"), t, gap));
  expect(out).toEqual([{ start: 0, end: 600_000, data: data("working") }]);
  // Rex unreadable for longer than the gap: ends at last seen.
  expect(advance(open, null, 700_000, gap)).toEqual([]);
  expect(open.size).toBe(0);
});

test("only an interpreter's script names the agent, not a command's arguments", () => {
  expect(scriptWord("node --no-warnings /opt/lib/codex/bin/codex.js exec claude")).toBe("/opt/lib/codex/bin/codex.js");
  expect(classify("node", "node", scriptWord("node /opt/lib/codex.js"))).toBe("Codex");
  // Arguments are never consulted for other programs: classify gets only name and argv0.
  expect(classify("nvim", "nvim")).toBe("Vim");
  expect(scriptWord("bun run /opt/lib/codex.js", "bun")).toBe("/opt/lib/codex.js");
  expect(scriptWord("deno run -A /opt/lib/gemini.ts")).toBe("/opt/lib/gemini.ts");
  expect(scriptWord("deno run -r --config deno.json /opt/lib/gemini.ts")).toBe("/opt/lib/gemini.ts");
  expect(scriptWord("bun --preload /opt/claude.js server.js")).toBe("server.js");
  expect(scriptWord("node run claude")).toBe("run");
  expect(scriptWord("python3 -m run claude")).toBe("run");
  expect(scriptWord("/Users/me/My Drive/bin/python3", "/Users/me/My Drive/bin/python3")).toBeUndefined();
  expect(classify("deno", "deno", "/opt/lib/gemini.ts")).toBe("Gemini");
  expect(scriptWord("node --require /opt/claude.js server.js")).toBe("server.js");
  expect(scriptWord("python3 -W ignore -m aider")).toBe("aider");
  expect(scriptWord("/Users/me/Library/Application Support/x/bin/node /opt/codex.js", "/Users/me/Library/Application Support/x/bin/node")).toBe("/opt/codex.js");
});

test("busySince counts each process's own CPU, so an exiting tool does not hide work", () => {
  const proc = (ppid: number, cpu: number) => ({ ppid, cpu, command: "" });
  const t0 = new Map([[100, proc(1, 10)], [101, proc(100, 20)]]);
  expect(busySince(t0, 100, 1000, new Map(), 0)).toBe(false); // first sight: nothing to compare
  // The compiler child exited; the agent used 3 s of CPU in 30 s (10%).
  const t1 = new Map([[100, proc(1, 13)]]);
  expect(busySince(t1, 100, 31000, new Map([[100, 10], [101, 20]]), 1000)).toBe(true);
  // Idle: 0.1 s in 30 s.
  expect(busySince(new Map([[100, proc(1, 13.1)]]), 100, 61000, new Map([[100, 13]]), 31000)).toBe(false);
  // The rate is over the last pass, even if this agent was not sampled the pass before.
  expect(busySince(new Map([[100, proc(1, 14.3)]]), 100, 91000, new Map([[100, 13.1]]), 61000)).toBe(true);
});

test("viewedPane picks the Rex pane a phone stamped most recently, while fresh", () => {
  const now = 1_000_000;
  const activity = { default: {
    "block:a": { activeAt: now - 1000, seenAt: now - 30_000 },
    "block:b": { activeAt: now - 90_000, seenAt: now - 4000 },
    "w1:p1": { seenAt: now - 1000 }, // another multiplexer's pane
  } };
  expect(viewedPane(activity, now, 20_000)).toEqual({ block: "block:b", at: now - 4000 });
  expect(viewedPane(activity, now + 30_000, 20_000)).toBeNull(); // the phone closed or locked
  expect(viewedPane(null, now, 20_000)).toBeNull();
  expect(viewedPane({ default: { "block:c": { seenAt: "soon" } } }, now, 20_000)).toBeNull();
  // The pane being recorded keeps winning while it is still stamped, even if another is newer.
  activity.default["block:a"].seenAt = now - 10_000;
  expect(viewedPane(activity, now, 20_000, "block:a", now - 15_000)).toEqual({ block: "block:a", at: now - 10_000 });
  // Not stamped since it was recorded: the phone moved on, so the newest pane wins.
  expect(viewedPane(activity, now, 20_000, "block:a", now - 10_000)).toEqual({ block: "block:b", at: now - 4000 });
});

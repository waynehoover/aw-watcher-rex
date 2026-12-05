import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, project, sessionsFromTitle } from "./aw-watcher-rex";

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
  expect(classify("htop")).toBe("htop");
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

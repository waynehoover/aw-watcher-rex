import { expect, test } from "bun:test";
import { classify, project, sessionFromTitle } from "./aw-watcher-rex";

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
});

test("sessionFromTitle finds the session and window labels", () => {
  const sessions = [
    { session_id: "s1", label: "api" },
    { session_id: "s2", label: "web - staging" },
    { session_id: "s3", label: "staging" },
  ];
  expect(sessionFromTitle("server - api", sessions)).toEqual({ session: sessions[0], window: "server" });
  expect(sessionFromTitle("logs - web - staging", sessions)).toEqual({ session: sessions[1], window: "logs" });
  expect(sessionFromTitle("a - b - staging", sessions)).toEqual({ session: sessions[2], window: "a - b" });
  expect(sessionFromTitle("Settings", sessions)).toBeNull();
});

test("project is the git root name, else the cwd name", () => {
  expect(project(import.meta.dir)).toBe(require("node:path").basename(import.meta.dir));
  expect(project("/tmp")).toBe("tmp");
  expect(project("")).toBe("");
});

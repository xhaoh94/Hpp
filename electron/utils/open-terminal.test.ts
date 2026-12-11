import { describe, expect, it } from "vitest";
import { terminalCandidates } from "./open-terminal";

describe("terminalCandidates", () => {
  it("Windows 优先 Windows Terminal，回退 cmd 新窗口", () => {
    const candidates = terminalCandidates("C:\\work", "win32");
    expect(candidates[0]).toMatchObject({ command: "wt.exe", args: ["-d", "C:\\work"] });
    expect(candidates[1].args).toEqual(["/c", "start", "", "cmd.exe", "/k"]);
  });

  it("macOS 用 Terminal 打开目录", () => {
    expect(terminalCandidates("/tmp/project", "darwin")[0]).toMatchObject({
      command: "open",
      args: ["-a", "Terminal", "/tmp/project"],
    });
  });

  it("Linux 提供多个终端回退", () => {
    const commands = terminalCandidates("/tmp/project", "linux").map((candidate) => candidate.command);
    expect(commands).toContain("x-terminal-emulator");
    expect(commands).toContain("xterm");
  });
});
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * 在系统终端里打开一个目录。
 *
 * 文件路径会落到所在目录；路径不存在时直接报错，不做隐式回退，避免把用户
 * 带到一个不相关的位置。终端进程以目标目录为 cwd 启动，Windows 优先用
 * Windows Terminal，找不到时回退到 cmd 新窗口。
 */

export interface OpenTerminalResult {
  success: boolean;
  error?: string;
}

export interface TerminalCandidate {
  command: string;
  args: string[];
}

export function terminalCandidates(
  cwd: string,
  platformName: NodeJS.Platform = process.platform,
): TerminalCandidate[] {
  if (platformName === "win32") {
    return [
      { command: "wt.exe", args: ["-d", cwd] },
      { command: process.env.ComSpec || "cmd.exe", args: ["/c", "start", "", "cmd.exe", "/k"] },
    ];
  }
  if (platformName === "darwin") {
    return [{ command: "open", args: ["-a", "Terminal", cwd] }];
  }
  return [
    { command: "x-terminal-emulator", args: [] },
    { command: "gnome-terminal", args: ["--working-directory", cwd] },
    { command: "konsole", args: ["--workdir", cwd] },
    { command: "xfce4-terminal", args: ["--working-directory", cwd] },
    { command: "xterm", args: [] },
  ];
}

function spawnDetached(candidate: TerminalCandidate, cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(candidate.command, candidate.args, {
        cwd,
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.once("error", () => finish(false));
      child.once("spawn", () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

export async function openInTerminal(targetPath: string): Promise<OpenTerminalResult> {
  const target = resolve(targetPath);
  const info = await stat(target).catch(() => null);
  if (!info) return { success: false, error: `路径不存在：${target}` };

  const cwd = info.isDirectory() ? target : dirname(target);
  for (const candidate of terminalCandidates(cwd)) {
    if (await spawnDetached(candidate, cwd)) return { success: true };
  }
  return { success: false, error: "没有找到可用的终端程序。" };
}
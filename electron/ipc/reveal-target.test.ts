import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { revealTargetInFileManager } from "./reveal-target";

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), "hpp-reveal-target-"));
}

function createShell() {
  return {
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => ""),
  };
}

describe("revealTargetInFileManager", () => {
  it("selects an existing file", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "artifact.exe");
    await writeFile(filePath, "bin");
    const shell = createShell();

    await expect(revealTargetInFileManager(filePath, shell)).resolves.toEqual({ success: true });
    expect(shell.showItemInFolder).toHaveBeenCalledWith(filePath);
    expect(shell.openPath).not.toHaveBeenCalled();

    await rm(dir, { recursive: true, force: true });
  });

  it("opens an existing directory directly", async () => {
    const dir = await makeTempDir();
    const shell = createShell();

    await expect(revealTargetInFileManager(dir, shell)).resolves.toEqual({ success: true });
    expect(shell.openPath).toHaveBeenCalledWith(dir);
    expect(shell.showItemInFolder).not.toHaveBeenCalled();

    await rm(dir, { recursive: true, force: true });
  });

  it("falls back to the parent directory when the artifact was deleted", async () => {
    const dir = await makeTempDir();
    const missing = join(dir, "release", "hp2p.exe");
    const shell = createShell();

    // 只建父目录，目标文件模拟被下一次构建替换掉。
    const { mkdir } = await import("fs/promises");
    await mkdir(join(dir, "release"));

    await expect(revealTargetInFileManager(missing, shell)).resolves.toEqual({ success: true, fellBackToParent: true });
    expect(shell.openPath).toHaveBeenCalledWith(join(dir, "release"));
    expect(shell.showItemInFolder).not.toHaveBeenCalled();

    await rm(dir, { recursive: true, force: true });
  });

  it("returns a readable error when neither target nor parent exists", async () => {
    const dir = await makeTempDir();
    const missing = join(dir, "gone", "hp2p.exe");
    const shell = createShell();

    const result = await revealTargetInFileManager(missing, shell);
    expect(result.success).toBe(false);
    expect(result.error).toContain("路径不存在");
    expect(result.error).not.toContain("ENOENT");
    expect(shell.openPath).not.toHaveBeenCalled();

    await rm(dir, { recursive: true, force: true });
  });

  it("reports a failure if the parent directory cannot be opened", async () => {
    const dir = await makeTempDir();
    const missing = join(dir, "gone.exe");
    const shell = createShell();
    shell.openPath.mockResolvedValueOnce("no file manager");

    const result = await revealTargetInFileManager(missing, shell);
    expect(result.success).toBe(false);
    expect(result.error).toContain("无法打开所在文件夹");
    expect(result.error).toContain(dir);

    await rm(dir, { recursive: true, force: true });
  });
});
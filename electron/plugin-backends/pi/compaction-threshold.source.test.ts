import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync(new URL("./worker.mjs", import.meta.url), "utf8");

describe("Pi 原生压缩阈值", () => {
  it("在会话层覆盖读取，禁止改写共享配置", () => {
    expect(worker).toContain("createPiCompactionSettings(");
    expect(worker).toContain("nativeCompaction?.setThreshold(session.model, command.contextCompactionThreshold)");
    const helper = readFileSync(new URL("./compaction-threshold.mjs", import.meta.url), "utf8");
    for (const source of [worker, helper]) {
      expect(source).not.toContain(".globalSettings");
      expect(source).not.toContain(".markModified");
    }
  });
});

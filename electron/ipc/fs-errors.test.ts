import { describe, expect, it } from "vitest";
import { formatFsError } from "./fs-errors";

describe("formatFsError", () => {
  it("turns ENOENT into a readable path message", () => {
    const error = Object.assign(new Error("ENOENT: no such file or directory, stat 'C:\\Project\\hp2p\\target\\release\\hp2p.exe'"), {
      code: "ENOENT",
    });
    expect(formatFsError(error, "C:\\Project\\hp2p\\target\\release\\hp2p.exe"))
      .toBe("路径不存在：C:\\Project\\hp2p\\target\\release\\hp2p.exe");
  });

  it("explains permission and busy errors", () => {
    expect(formatFsError(Object.assign(new Error("x"), { code: "EACCES" }), "C:\\a.txt"))
      .toBe("没有访问权限：C:\\a.txt");
    expect(formatFsError(Object.assign(new Error("x"), { code: "EBUSY" }), "C:\\a.exe"))
      .toBe("文件正被其他程序占用：C:\\a.exe");
  });

  it("keeps unknown errors but appends the path", () => {
    expect(formatFsError(new Error("disk exploded"), "C:\\a.txt"))
      .toBe("disk exploded（C:\\a.txt）");
  });
});
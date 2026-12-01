import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hashBaselineContent,
  ReviewBaselineStore,
} from "./baseline-store";

const tempDirs: string[] = [];
const createStore = () => {
  const root = mkdtempSync(join(tmpdir(), "hpp-baseline-store-"));
  tempDirs.push(root);
  return { root, store: new ReviewBaselineStore(root) };
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const objectPath = (root: string, sha: string) => join(root, "objects", sha.slice(0, 2), sha);

describe("ReviewBaselineStore", () => {
  it("persists the before bytes and only fingerprints the after bytes", () => {
    const { root, store } = createStore();
    const before = Buffer.from("原始内容\r\n第二行\r\n", "utf8");
    const after = Buffer.from("修改后内容\r\n第二行\r\n", "utf8");

    const ref = store.persist(before, after);

    expect(ref.before).toBe(hashBaselineContent(before));
    expect(ref.after).toBe(hashBaselineContent(after));
    expect(store.get(ref.before as string).equals(before)).toBe(true);
    // after 不落全文，只保留指纹。
    expect(existsSync(objectPath(root, ref.after as string))).toBe(false);
  });

  it("records the pre-edit mode for deleted files", () => {
    const { store } = createStore();
    const ref = store.persist(Buffer.from("#!/bin/sh\n"), null, 0o755);
    expect(ref.beforeMode).toBe(0o755);
    // 文件原本不存在时没有可恢复的权限位。
    expect(store.persist(null, Buffer.from("new\n"), 0o755).beforeMode).toBeUndefined();
  });

  it("treats missing files as null references", () => {
    const { store } = createStore();
    expect(store.persist(null, Buffer.from("new\n"))).toMatchObject({ before: null });
    expect(store.persist(Buffer.from("old\n"), null)).toMatchObject({ after: null });
  });

  it("deduplicates identical content by hash", () => {
    const { root, store } = createStore();
    const content = Buffer.from("same\n");
    const first = store.put(content);
    const second = store.put(Buffer.from("same\n"));

    expect(second).toBe(first);
    expect(readdirSync(join(root, "objects", first.slice(0, 2)))).toHaveLength(1);
  });

  it("rejects a corrupt or missing object instead of returning wrong bytes", () => {
    const { root, store } = createStore();
    const sha = store.put(Buffer.from("original\n"));
    writeFileSync(objectPath(root, sha), "tampered\n", "utf8");

    expect(() => store.get(sha)).toThrow("校验失败");
    expect(() => store.get("f".repeat(64))).toThrow("已失效");
    expect(() => store.get("../../etc/passwd")).toThrow("标识无效");
  });

  it("rejects content beyond the snapshot size limit", () => {
    const { store } = createStore();
    expect(() => store.put(Buffer.alloc(10 * 1024 * 1024 + 1))).toThrow("文件过大");
  });

  it("prunes old objects while keeping fresh ones", () => {
    const { root, store } = createStore();
    const oldSha = store.put(Buffer.from("old\n"));
    const freshSha = store.put(Buffer.from("fresh\n"));
    const oldPath = objectPath(root, oldSha);
    const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(oldPath, past, past);

    store.prune(7 * 24 * 60 * 60 * 1000);

    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(objectPath(root, freshSha))).toBe(true);
  });
});
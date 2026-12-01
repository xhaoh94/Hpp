import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ReviewUndoBaselineRef } from "../../shared/review-undo";

/**
 * 审核撤销的「修改前内容」快照库。
 *
 * 撤销真正需要的是工具执行前的文件字节，而不是一段可能失真的 unified patch。
 * 本模块把这些字节按内容寻址落盘，diff 条目只携带 sha256 引用：
 *
 *   { before: <sha256> | null, after: <sha256> | null }
 *
 * before 为 null 表示文件原本不存在；after 为 null 表示文件最终被删除。
 * after 只存哈希，用于撤销前校验磁盘内容是否仍是本轮结束时的状态，
 * 避免把后续轮次的改动一起回退。
 *
 * 该模块同时被插件宿主进程（TurnFileDiffFallback）和主进程
 * （ReviewUndoService）使用，两边通过同一个 dataDir 共享目录。
 */

const MAX_BASELINE_BYTES = 10 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f\d]{64}$/;

export const hashBaselineContent = (content: Buffer) =>
  createHash("sha256").update(content).digest("hex");

export interface ReviewBaselineSink {
  persist(
    before: Buffer | null,
    after: Buffer | null,
    beforeMode?: number,
  ): ReviewUndoBaselineRef;
}

export interface ReviewBaselineReader {
  get(sha: string): Buffer;
}

export class ReviewBaselineStore implements ReviewBaselineSink, ReviewBaselineReader {
  private readonly objectsRoot: string;

  constructor(root: string) {
    this.objectsRoot = join(root, "objects");
  }

  static fromDataDir(dataDir: string | undefined | null): ReviewBaselineStore | null {
    const trimmed = typeof dataDir === "string" ? dataDir.trim() : "";
    return trimmed ? new ReviewBaselineStore(join(trimmed, "review-baselines")) : null;
  }

  persist(
    before: Buffer | null,
    after: Buffer | null,
    beforeMode?: number,
  ): ReviewUndoBaselineRef {
    return {
      before: before ? this.put(before) : null,
      after: after ? hashBaselineContent(after) : null,
      ...(before && typeof beforeMode === "number" ? { beforeMode: beforeMode & 0o777 } : {}),
    };
  }

  /** 写入内容并返回 sha256；相同内容天然去重。 */
  put(content: Buffer): string {
    if (!Buffer.isBuffer(content)) throw new Error("修改前快照必须是字节内容");
    if (content.length > MAX_BASELINE_BYTES) throw new Error("文件过大，无法创建撤销快照");
    const sha = hashBaselineContent(content);
    const target = this.objectPath(sha);
    if (existsSync(target)) return sha;
    mkdirSync(dirname(target), { recursive: true });
    const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, content);
      renameSync(tempPath, target);
    } catch (error) {
      // 另一个进程（或同一宿主进程的并发工具调用）可能刚写入了相同内容。
      // 只要目标已经存在、且内容一致，就视为成功，避免凭空失去撤销能力。
      if (!existsSync(target)) throw error;
    } finally {
      rmSync(tempPath, { force: true });
    }
    return sha;
  }

  /** 读取并校验内容；对象缺失或损坏时抛错，让撤销直接禁用而不是写错内容。 */
  get(sha: string): Buffer {
    if (!SHA256_PATTERN.test(sha)) throw new Error("修改前快照标识无效");
    const target = this.objectPath(sha);
    if (!existsSync(target)) throw new Error("修改前快照已失效");
    const content = readFileSync(target);
    if (hashBaselineContent(content) !== sha) throw new Error("修改前快照校验失败");
    return content;
  }

  /** 清理超过 maxAgeMs 未被引用的旧快照；启动时调用一次即可。 */
  prune(maxAgeMs: number, now = Date.now()): void {
    if (!existsSync(this.objectsRoot)) return;
    for (const bucket of readdirSync(this.objectsRoot, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bucketPath = join(this.objectsRoot, bucket.name);
      for (const entry of readdirSync(bucketPath, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const filePath = join(bucketPath, entry.name);
        try {
          if (now - statSync(filePath).mtimeMs > maxAgeMs) rmSync(filePath, { force: true });
        } catch {
          // 读取失败（杀软/文件占用）时保留该对象：宁可多占一点磁盘，
          // 也不能因为一次 stat 失败把同目录里的新快照一并清掉。
        }
      }
    }
  }

  private objectPath(sha: string) {
    return join(this.objectsRoot, sha.slice(0, 2), sha);
  }
}
export type ReviewUndoFileStatus = "added" | "deleted" | "modified";

/**
 * 工具执行前的文件内容引用（内容寻址）。
 * before 为 null 表示文件原本不存在；after 为 null 表示本轮结束时文件不存在。
 * after 只用于校验磁盘内容仍是本轮结束状态，不存储全文。
 */
export interface ReviewUndoBaselineRef {
  before: string | null;
  after: string | null;
  /** 修改前文件的 POSIX 权限位（0o777 掩码）；Windows 上可能不可用。 */
  beforeMode?: number;
}

export interface ReviewUndoSourceFile {
  file: string;
  patches: string[];
  status?: string;
  statusExplicit?: boolean;
  /**
   * 主进程在工具执行前抓取的「修改前」快照引用。撤销只信任这份快照，
   * 不再从 patches 反向推导——provider 补丁可能过期、被截断或包含
   * 与当前磁盘不一致的上下文。缺失时该文件不可撤销。
   */
  baselineRef?: ReviewUndoBaselineRef;
}

export interface PrepareReviewUndoRequest {
  reviewId: string;
  projectPath: string;
  files: ReviewUndoSourceFile[];
}

export interface ReviewUndoFileState {
  file: string;
  status: ReviewUndoFileStatus;
  patch: string;
  additions: number;
  deletions: number;
  hunkCount: number;
  undoable: boolean;
  reverted: boolean;
  error?: string;
}

export interface ReviewUndoState {
  transactionId: string;
  version: number;
  files: ReviewUndoFileState[];
  canUndoAll: boolean;
  allReverted: boolean;
  undoAllReason?: string;
}

export type ReviewUndoTarget =
  | { kind: "hunk"; file: string; hunkIndex: number; changeIndex?: number }
  | { kind: "file"; file: string }
  | { kind: "all" };

export type ReviewUndoResult =
  | { success: true; state: ReviewUndoState; backupPath?: string }
  | { success: false; error: string; stale?: boolean };

export type ReviewUndoLoadResult =
  | { success: true; state: ReviewUndoState | null }
  | { success: false; error: string };
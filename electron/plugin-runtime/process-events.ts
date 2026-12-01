import { countPatchChanges, patchDescribesChange } from "./unified-patch";
import { fallbackCommandDescription } from "../../shared/command-description";
import { PROCESS_DETAIL_MAX_CHARS } from "../../shared/text-limits";
import type { ComputedFileDiff } from "./turn-file-diff";

export type NormalizedToolKind =
  | "read_file"
  | "list_dir"
  | "write_file"
  | "edit_file"
  | "run_command"
  | "search_files"
  | "search_text"
  | "web_fetch"
  | "web_search"
  | "question"
  | "unknown";

export interface NormalizedProcessFile {
  file: string;
  label?: string;
  /** presented = 模型通过 present_files 显式声明的交付物，不是写盘动作。 */
  action?: "read" | "listed" | "edited" | "modified" | "written" | "presented";
  patch?: string;
  additions?: number;
  deletions?: number;
  status?: "added" | "deleted" | "modified";
  /** true only when the provider explicitly supplied a file lifecycle status. */
  statusExplicit?: boolean;
}

export interface NormalizedToolPayload {
  type: "tool_start" | "tool_end";
  toolName: string;
  toolCallId?: string;
  toolKind: NormalizedToolKind;
  requestId?: string;
  method?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  detail?: string;
  outputText?: string;
  errorText?: string;
  files?: NormalizedProcessFile[];
  status?: "added" | "deleted" | "modified";
  /** true only when the provider explicitly supplied a file lifecycle status. */
  statusExplicit?: boolean;
  filePath?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  command?: string;
  /** 模型自己写的一句话意图（如「查看空闲时长的渲染位置」），用作命令条目标题。 */
  description?: string;
  exitCode?: number;
  /** 后端上报的工具自身执行耗时（毫秒）。比宿主侧事件时间戳相减更准。 */
  durationMs?: number;
  /** 嵌套工具调用的父调用 id（父工具通过 ctx.executeTool() 发起，如 codemode 脚本）。 */
  parentToolCallId?: string;
  pattern?: string;
  question?: unknown;
  prompt?: unknown;
  message?: unknown;
  questions?: unknown;
  options?: unknown;
}

export interface NormalizedFileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status?: "added" | "deleted" | "modified";
  statusExplicit?: boolean;
  /** 修改前快照引用；审核撤销只信任它，不从 patch 反向推导。 */
  baselineRef?: { before: string | null; after: string | null };
}

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): UnknownRecord =>
  isRecord(value) ? value : {};

const toPositiveNumber = (value: unknown): number | undefined => {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : undefined;
};

const getExitCode = (data: UnknownRecord, result: unknown): number | undefined => {
  const resultRecord = asRecord(result);
  const candidates = [
    data.exitCode,
    data.exit_code,
    resultRecord.exitCode,
    resultRecord.exit_code,
    resultRecord.code,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate)) return candidate;
  }
  return undefined;
};

const normalizeEventToken = (value: unknown) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s._:-]+/g, "");

export const isContextCompactionLike = (...values: unknown[]) => {
  const normalized = values.map(normalizeEventToken).filter(Boolean);
  return normalized.some((value) =>
    value.includes("contextcompaction") ||
    value.includes("compactedcontext") ||
    value.includes("compactcontext") ||
    value.includes("contextcompact") ||
    value.includes("contextsummary") ||
    value.includes("summarizecontext") ||
    value.includes("contextsummarized") ||
    value.includes("conversationcompaction") ||
    value.includes("conversationcompacted") ||
    value.includes("conversationcompact") ||
    value.includes("memorycompaction") ||
    value.includes("压缩上下文") ||
    value.includes("上下文压缩") ||
    value.includes("上下文已自动压缩")
  );
};

const TOOL_KIND_ALIASES: Record<Exclude<NormalizedToolKind, "unknown">, string[]> = {
  read_file: ["read", "readfile", "read_file", "view", "view_file", "open_file"],
  list_dir: [
    "list",
    "list_dir",
    "list_directory",
    "ls",
    "readdir",
    "read_dir",
    "read_directory",
    "readfolder",
    "read_folder",
    "tree",
    "directory_tree",
  ],
  write_file: ["write", "writefile", "write_file", "create", "create_file"],
  edit_file: [
    "edit",
    "edit_file",
    "multiedit",
    "multi_edit",
    "apply_patch",
    "patch",
    "str_replace_editor",
    "str_replace_based_edit_tool",
    "replace_in_file",
  ],
  run_command: [
    "bash",
    "shell",
    "sh",
    "powershell",
    "pwsh",
    "cmd",
    "run",
    "run_command",
    "runcommand",
    "execute",
    "exec",
    "execute-cli",
    "execute_cli",
    "execute_command",
    "executecommand",
    "terminal",
  ],
  search_files: ["glob", "find", "fd", "file_search", "search_files"],
  search_text: ["grep", "rg", "search", "search_text", "content_search"],
  web_fetch: ["webfetch", "web_fetch", "fetch", "fetch_url"],
  web_search: ["websearch", "web_search", "search_web"],
  question: [
    "question",
    "questionnaire",
    "ask",
    "ask_question",
    "ask-followup-question",
    "ask_followup_question",
    "ask-user-question",
    "ask_user",
    "ask_user_question",
    "user_ask_question",
    "request_user",
    "request_user_input",
    "request_user_selection",
  ],
};

const normalizeName = (value: unknown) => String(value || "").trim().toLowerCase();

const matchesToolAlias = (normalized: string, alias: string) =>
  normalized === alias ||
  normalized.endsWith(`.${alias}`) ||
  normalized.endsWith(`/${alias}`) ||
  normalized.endsWith(`:${alias}`) ||
  normalized.endsWith(`__${alias}`);

const getNestedValue = (value: unknown, path: string[]): unknown => {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

const findFirstString = (value: unknown, paths: string[][]): string => {
  for (const path of paths) {
    const found = getNestedValue(value, path);
    if (typeof found === "string" && found.trim()) return found;
  }
  return "";
};

const tryParseJson = (value: string): unknown => {
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
};

export const unwrapToolText = (value: unknown, depth = 0): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const parsed = depth < 2 ? tryParseJson(value) : undefined;
    if (parsed !== undefined) {
      const parsedText = unwrapToolText(parsed, depth + 1);
      if (parsedText !== undefined) return parsedText;
    }
    return value;
  }
  if (typeof value !== "object") return undefined;

  const record = asRecord(value);
  const content = record.content;
  if (Array.isArray(content)) {
    const text = content
      .map((item) => {
        if (typeof item === "string") return item;
        const itemRecord = asRecord(item);
        if (itemRecord.type === "text" && typeof itemRecord.text === "string") return itemRecord.text;
        if (typeof itemRecord.text === "string") return itemRecord.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
    if (text.trim()) return text;
  }

  if (typeof record.text === "string" && (!record.type || record.type === "text")) {
    return record.text;
  }

  const stdout = typeof record.stdout === "string" ? record.stdout : "";
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  if (stdout || stderr) return [stdout, stderr].filter(Boolean).join("\n");

  for (const key of ["output", "result", "message"]) {
    const text = record[key];
    if (typeof text === "string") return text;
  }

  return undefined;
};

const stringifyProcessValue = (value: unknown) => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const truncateDetail = (value: string) => {
  const maxLength = PROCESS_DETAIL_MAX_CHARS;
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}...`;
};

const getFileName = (filePath: string) => {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
};

export const extractFilePathFromPatch = (patch: string): string => {
  const lines = patch.split("\n");
  for (const line of lines) {
    const match =
      line.match(/^\*\*\*\s+(?:Add|Update|Delete) File:\s+(.+)$/) ||
      line.match(/^diff --git\s+a\/.+\s+b\/(.+)$/) ||
      line.match(/^\+\+\+\s+(?:b\/)?(.+)$/) ||
      line.match(/^---\s+(?:a\/)?(.+)$/);
    if (!match) continue;
    const filePath = match[1].trim();
    if (filePath && filePath !== "/dev/null") return filePath;
  }
  return "";
};

const getToolKind = (toolName: unknown, command: string, patch: string): NormalizedToolKind => {
  const normalized = normalizeName(toolName);
  for (const [kind, aliases] of Object.entries(TOOL_KIND_ALIASES) as Array<[NormalizedToolKind, string[]]>) {
    if (aliases.some((alias) => matchesToolAlias(normalized, alias))) return kind;
  }
  if (patch) return "edit_file";
  if (command && !normalized) return "run_command";
  return "unknown";
};

export const isQuestionToolName = (toolName: unknown): boolean =>
  getToolKind(toolName, "", "") === "question";

const getToolPath = (
  toolKind: NormalizedToolKind,
  data: unknown,
  args: unknown,
  result: unknown,
  patchFilePath: string
): string => {
  if (patchFilePath) return patchFilePath;
  if (!["read_file", "list_dir", "write_file", "edit_file"].includes(toolKind)) return "";

  return findFirstString(
    { args, result, data },
    [
      ["args", "filePath"],
      ["args", "file_path"],
      ["args", "path"],
      ["args", "file"],
      ["args", "filename"],
      ["args", "fileName"],
      ["args", "target_file"],
      ["args", "targetFile"],
      ["args", "directory"],
      ["args", "directory_path"],
      ["args", "directoryPath"],
      ["args", "dir"],
      ["data", "filePath"],
      ["data", "file_path"],
      ["data", "path"],
      ["data", "file"],
      ["data", "filename"],
      ["data", "fileName"],
      ["data", "directory"],
      ["data", "directory_path"],
      ["data", "directoryPath"],
      ["result", "filePath"],
      ["result", "file_path"],
      ["result", "path"],
      ["result", "file"],
      ["result", "filename"],
      ["result", "fileName"],
      ["result", "directory"],
      ["result", "directory_path"],
      ["result", "directoryPath"],
    ]
  );
};

const getPatch = (data: unknown, args: unknown, result: unknown): string => {
  const directPatch = findFirstString(
    { data, args, result },
    [
      ["result", "gitDiff", "patch"],
      ["result", "details", "patch"],
      ["result", "details", "diff"],
      ["result", "patch"],
      ["result", "diff"],
      ["args", "patch"],
      ["args", "diff"],
      ["data", "patch"],
      ["data", "diff"],
    ]
  );
  if (directPatch) {
    // 部分 provider 的结构化 tool_result 会把补丁按 JSON 字符串再编码
    // 一层，换行以字面 \n 传入。真正可 git apply 的补丁必然含真实换行，
    // 因此仅在「没有任何真实换行却含字面 \n」时才反转义，避免破坏
    // 内容里恰好包含反斜杠+n 文本的多行补丁。
    if (!directPatch.includes("\n") && directPatch.includes("\\n")) {
      return directPatch.replace(/\\n/g, "\n");
    }
    return directPatch;
  }

  const resultRecord = asRecord(result);
  const structuredPatch = Array.isArray(resultRecord.structuredPatch) ? resultRecord.structuredPatch : [];
  return structuredPatch.flatMap((rawHunk) => {
    const hunk = asRecord(rawHunk);
    if (!Array.isArray(hunk.lines)) return [];
    const oldStart = Number(hunk.oldStart || 0);
    const oldLines = Number(hunk.oldLines || 0);
    const newStart = Number(hunk.newStart || 0);
    const newLines = Number(hunk.newLines || 0);
    return [`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, ...hunk.lines.map(String)];
  }).join("\n");
};

/**
 * 命令字段有两种形态：字符串（Claude/Pi/OpenCode）或 argv 数组（Codex 的
 * shell 调用是 `["bash", "-lc", "…"]`）。数组只拼成一行用于展示，不参与执行。
 */
const coerceCommandText = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return "";
};

const getCommand = (args: unknown, data: unknown): string => {
  const argsRecord = asRecord(args);
  const dataRecord = asRecord(data);
  return coerceCommandText(argsRecord.command)
    || coerceCommandText(argsRecord.cmd)
    || coerceCommandText(argsRecord.script)
    || coerceCommandText(dataRecord.command)
    || coerceCommandText(dataRecord.cmd)
    || coerceCommandText(dataRecord.script);
};

const getPattern = (args: unknown, data: unknown): string =>
  findFirstString(
    { args, data },
    [
      ["args", "pattern"],
      ["args", "query"],
      ["args", "glob"],
      ["data", "pattern"],
      ["data", "query"],
      ["data", "glob"],
    ]
  );

const buildFiles = (
  toolKind: NormalizedToolKind,
  filePath: string,
  patch: string,
  additions?: number,
  deletions?: number,
  status?: NormalizedProcessFile["status"],
  statusExplicit = false,
): NormalizedProcessFile[] => {
  if (!filePath) return [];

  const action =
    toolKind === "read_file" ? "read" :
    toolKind === "list_dir" ? "listed" :
    toolKind === "write_file" ? "written" :
    toolKind === "edit_file" ? "edited" :
    undefined;

  if (!action) return [];

  return [{
    file: filePath,
    label: getFileName(filePath),
    action,
    patch: patch || undefined,
    additions,
    deletions,
    status: status || (patch ? "modified" : undefined),
    statusExplicit,
  }];
};

/** present_files 的别名：插件侧固定这个工具名，第三方 MCP 可能带命名空间前缀。 */
const PRESENT_TOOL_ALIASES = ["present_files", "presentfiles", "present_file"];

const isPresentTool = (toolName: unknown) => {
  const normalized = normalizeName(toolName);
  return PRESENT_TOOL_ALIASES.some((alias) => matchesToolAlias(normalized, alias));
};

/**
 * 模型显式声明的交付物。插件的 execute 会把相对路径解析成绝对路径放进
 * details.files；details 缺失时退回模型原始入参（工作区外的路径也能用）。
 */
const getPresentedFiles = (toolName: unknown, args: unknown, result: unknown): NormalizedProcessFile[] => {
  if (!isPresentTool(toolName)) return [];
  const resultDetails = asRecord(asRecord(result).details);
  const argObject = asRecord(args);
  const detailFiles = resultDetails.files;
  const argFiles = Array.isArray(argObject.files) ? argObject.files : argObject.paths;
  const list = Array.isArray(detailFiles) ? detailFiles : Array.isArray(argFiles) ? argFiles : [];
  const seen = new Set<string>();
  const files: NormalizedProcessFile[] = [];
  for (const item of list) {
    const path = typeof item === "string" ? item.trim() : "";
    if (!path || seen.has(path)) continue;
    seen.add(path);
    files.push({ file: path, label: getFileName(path), action: "presented" });
  }
  return files;
};

const getErrorText = (data: UnknownRecord, result: unknown) => {
  const direct = unwrapToolText(data.error);
  if (direct) return direct;
  if (typeof data.message === "string") return data.message;
  if (data.error) return stringifyProcessValue(data.error);
  const resultRecord = asRecord(result);
  const resultError = unwrapToolText(resultRecord.error);
  if (resultError) return resultError;
  if (resultRecord.error) return stringifyProcessValue(resultRecord.error);
  const resultText = unwrapToolText(result);
  if (resultText) return resultText;
  if (result !== undefined && result !== null) return stringifyProcessValue(result);
  return "";
};

const buildDetail = (payload: {
  phase: "tool_start" | "tool_end";
  toolKind: NormalizedToolKind;
  command: string;
  outputText?: string;
  errorText?: string;
  rawDetail?: unknown;
  isError?: boolean;
}) => {
  const lines: string[] = [];
  const detailAllowedKinds: NormalizedToolKind[] = [
    "run_command",
    "search_files",
    "search_text",
    "web_fetch",
    "web_search",
    "unknown",
  ];
  if (payload.toolKind === "run_command" && payload.command) {
    lines.push(`$ ${payload.command}`);
  }
  if (payload.isError && payload.errorText) {
    lines.push(payload.errorText);
  } else if (payload.outputText && detailAllowedKinds.includes(payload.toolKind)) {
    lines.push(payload.outputText);
  } else if (detailAllowedKinds.includes(payload.toolKind) && typeof payload.rawDetail === "string" && payload.rawDetail.trim()) {
    lines.push(payload.rawDetail);
  }
  const detail = lines.filter(Boolean).join("\n");
  return detail ? truncateDetail(detail) : undefined;
};

export const normalizeToolEvent = (
  phase: "tool_start" | "tool_end",
  data: unknown
): NormalizedToolPayload => {
  const dataRecord = asRecord(data);
  const args =
    dataRecord.args ||
    dataRecord.input ||
    dataRecord.parameters ||
    dataRecord.toolInput ||
    dataRecord.tool_input ||
    dataRecord.arguments;
  const result = dataRecord.result !== undefined ? dataRecord.result : dataRecord.output;
  const exitCode = getExitCode(dataRecord, result);
  const toolName = String(dataRecord.toolName || dataRecord.name || dataRecord.tool || "tool");
  const toolCallId = dataRecord.toolCallId || dataRecord.callId || dataRecord.callID || dataRecord.id;
  const patch = getPatch(data, args || {}, result || {});
  const command = getCommand(args || {}, data);
  const pattern = getPattern(args || {}, data);
  const toolKind = getToolKind(toolName, command, patch);
  const detailObject = asRecord(dataRecord.detail);
  const argsObject = asRecord(args);
  // 工具参数里的 description 是模型写给用户看的意图（pi 的 bash 由 Hpp 补了这个参数，
  // Claude Code 一类后端原生就有），后面会被当成命令条目标题。
  const writtenDescription = typeof argsObject.description === "string"
    ? argsObject.description.trim().replace(/\s+/g, " ")
    : "";
  // 其他后端不带 description 时按命令推断，避免命令明细全部退化成「命令」。
  const description = writtenDescription || (
    toolKind === "run_command" ? fallbackCommandDescription(command, toolName) : ""
  );
  const patchFilePath = patch ? extractFilePathFromPatch(patch) : "";
  const filePath = getToolPath(toolKind, data, args || {}, result || {}, patchFilePath);
  const changes = patch ? countPatchChanges(patch) : { additions: undefined, deletions: undefined };
  const durationMs = toPositiveNumber(dataRecord.durationMs);
  const parentToolCallId = dataRecord.parentToolCallId
    ? String(dataRecord.parentToolCallId)
    : undefined;
  const outputText = unwrapToolText(result);
  const errorText = dataRecord.isError ? getErrorText(dataRecord, result) : undefined;
  const statusCandidate = dataRecord.status
    ?? asRecord(result).status
    ?? asRecord(dataRecord.detail).status;
  const explicitStatus = statusCandidate === "added"
    || statusCandidate === "deleted"
    || statusCandidate === "modified"
    ? statusCandidate
    : undefined;
  const files = buildFiles(
    toolKind,
    filePath,
    patch,
    changes.additions,
    changes.deletions,
    explicitStatus,
    explicitStatus !== undefined,
  );
  // 模型显式声明的产物优先于写盘推断：presented 的文件不走扩展名/位置过滤。
  const presentedFiles = getPresentedFiles(toolName, args || {}, result || {});
  const entryFiles = presentedFiles.length > 0 ? presentedFiles : files;
  const detail = buildDetail({
    phase,
    toolKind,
    command,
    outputText,
    errorText,
    rawDetail: dataRecord.detail,
    isError: !!dataRecord.isError,
  });

  return {
    type: phase,
    toolName,
    toolCallId: toolCallId ? String(toolCallId) : undefined,
    toolKind,
    requestId: toolKind === "question" && toolCallId ? String(toolCallId) : undefined,
    method: toolKind === "question" ? toolName : undefined,
    args,
    result,
    isError: !!dataRecord.isError,
    detail,
    outputText,
    errorText,
    files: entryFiles.length > 0 ? entryFiles : undefined,
    status: explicitStatus,
    statusExplicit: explicitStatus !== undefined,
    filePath: filePath || undefined,
    patch: patch || undefined,
    additions: changes.additions,
    deletions: changes.deletions,
    command: command || undefined,
    ...(description ? { description } : {}),
    exitCode,
    // 条件展开而非写 undefined：键存在本身会让下游的 hasOwnProperty 判断误判为「有耗时」。
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {}),
    pattern: pattern || undefined,
    question: dataRecord.question || detailObject.question || argsObject.question || argsObject.prompt || undefined,
    prompt: dataRecord.prompt || detailObject.prompt || argsObject.prompt || undefined,
    message: dataRecord.message || detailObject.message || argsObject.message || undefined,
    questions: dataRecord.questions || detailObject.questions || argsObject.questions || undefined,
    options: dataRecord.options || detailObject.options || argsObject.options || argsObject.choices || undefined,
  };
};

export const withoutToolDiffPayload = <T extends object>(event: T): T => {
  const record = event as UnknownRecord;
  const files = Array.isArray(record.files)
    ? record.files.map((rawFile) => {
        const file = { ...asRecord(rawFile) };
        delete file.patch;
        delete file.additions;
        delete file.deletions;
        delete file.status;
        delete file.statusExplicit;
        // 写入动作本身是「这个文件确实被改过」的证据。action 不能带到 process
        // 条目里（会被当成重复的变更再次记录），但完全丢掉会让源码文件在
        // diff 面板和产物清单里同时消失。保留一个只读标记即可。
        if (["edited", "modified", "written"].includes(String(file.action || ""))) {
          file.changed = true;
          file.action = undefined;
        }
        return file;
      })
    : record.files;
  const sanitized = { ...record, files } as UnknownRecord;
  delete sanitized.patch;
  delete sanitized.additions;
  delete sanitized.deletions;
  delete sanitized.status;
  delete sanitized.statusExplicit;
  return sanitized as T;
};

/**
 * 把一次工具事件转成可审核的文件差异。
 *
 * `fallback` 由 TurnFileDiffTracker 算出：工具执行前抓磁盘快照、执行后再读一次，
 * 得到「本轮起点 → 当前内容」的真实差异。
 *
 * 优先级：**自算兜底 > provider 补丁 > provider 生命周期声明 > 不出 diff**。
 *
 * 兜底之所以排在 provider 补丁前面，是因为它由磁盘真实内容算出，反向应用必然
 * 成功；而 provider 的补丁常常基于过期上下文——看着有正常的 +/- 行、能骗过
 * 「是否算变更」的检查，正反向却都 apply 不上，这正是「审核弹窗显示无法撤销」
 * 的主要成因。有实测数据时，以实测为准。
 *
 * 另一个关键点：provider 只回报文件路径 + modified 状态、却不带补丁时，绝不能再
 * 产出 `{ patch: "", additions: 0, deletions: 0 }` 这种条目。它会让 diff 卡片
 * 显示 +0 -0，而审核撤销拿到空补丁后只能拒绝，用户看到的就是「改了但撤不掉」。
 */
export const buildDiffsFromToolEvent = (
  payload: Pick<NormalizedToolPayload, "patch" | "filePath" | "additions" | "deletions" | "isError" | "status" | "statusExplicit">,
  fallback?: ComputedFileDiff | null,
): NormalizedFileDiff[] => {
  if (payload.isError || !payload.filePath) return [];

  if (fallback && patchDescribesChange(fallback.patch)) {
    return [{
      file: fallback.file,
      patch: fallback.patch,
      additions: fallback.additions,
      deletions: fallback.deletions,
      status: fallback.status,
      statusExplicit: fallback.statusExplicit,
      ...(fallback.baselineRef ? { baselineRef: fallback.baselineRef } : {}),
    }];
  }

  // provider 补丁必须保留原始字节：CRLF 文件补丁的 hunk 行尾携带 \r，
  // trim() 会剥掉首尾 \r 导致 git apply 逐字节匹配失败。判空用 trim，
  // 实际使用的补丁只去掉尾随换行符本身。
  const providerPatchRaw = typeof payload.patch === "string" ? payload.patch : "";
  const providerPatch = providerPatchRaw.trim() ? providerPatchRaw.replace(/\n+$/, "") : "";
  if (patchDescribesChange(providerPatch)) {
    const counts = countPatchChanges(providerPatch);
    return [{
      file: payload.filePath,
      patch: providerPatch,
      additions: counts.additions || payload.additions || 0,
      deletions: counts.deletions || payload.deletions || 0,
      status: payload.status,
      statusExplicit: payload.statusExplicit === true,
    }];
  }

  // provider 明确声明的新建/删除是真实生命周期变更。空文件没有内容差异，
  // 补丁为空也成立；撤销时要能把它删掉或建回来，所以必须放行。
  if (payload.statusExplicit === true && (payload.status === "added" || payload.status === "deleted")) {
    return [{
      file: payload.filePath,
      patch: providerPatch,
      additions: payload.additions || 0,
      deletions: payload.deletions || 0,
      status: payload.status,
      statusExplicit: true,
    }];
  }

  return [];
};

export const normalizeQuestionProcessEvent = (data: unknown) => {
  const dataRecord = asRecord(data);
  const detailObject = asRecord(dataRecord.detail);
  const argsObject = asRecord(dataRecord.args);
  const inputObject = asRecord(dataRecord.input);
  const detailParams = asRecord(detailObject.params);
  const prompt =
    dataRecord.title ||
    dataRecord.question ||
    dataRecord.prompt ||
    dataRecord.message ||
    dataRecord.placeholder ||
    findFirstString(data, [
      ["detail", "title"],
      ["detail", "message"],
      ["detail", "question"],
      ["detail", "prompt"],
      ["args", "title"],
      ["args", "message"],
      ["args", "question"],
      ["args", "prompt"],
      ["input", "title"],
      ["input", "message"],
      ["input", "question"],
      ["input", "prompt"],
    ]);
  const questions =
    dataRecord.questions ||
    detailObject.questions ||
    detailParams.questions ||
    argsObject.questions ||
    inputObject.questions;
  const options =
    dataRecord.options ||
    detailObject.options ||
    detailObject.choices ||
    detailParams.options ||
    detailParams.choices ||
    argsObject.options ||
    argsObject.choices ||
    inputObject.options ||
    inputObject.choices;
  const detail =
    prompt ||
    unwrapToolText(dataRecord.args) ||
    unwrapToolText(dataRecord.input) ||
    (typeof dataRecord.detail === "string" ? dataRecord.detail : stringifyProcessValue(dataRecord.detail || data));

  return {
    type: "process_event",
    entryType: "question",
    kind: "question",
    requestId: dataRecord.requestId || dataRecord.id || dataRecord.toolCallId || dataRecord.callId || detailObject.id,
    method: dataRecord.method || dataRecord.toolName || dataRecord.name || dataRecord.type,
    // 上游（例如 Pi 的 UI 请求兜底）可能已经带了「正在询问用户」前缀，
    // 直接再拼一次会得到「正在询问用户: 正在询问用户」这种没有信息量的标题。
    title: (() => {
      const text = prompt ? String(prompt) : "";
      if (!text) return "正在询问用户";
      if (/^正在询问用户(?:\s*[:：].*)?$/.test(text)) return text;
      return `正在询问用户: ${text}`;
    })(),
    detail,
    prompt: prompt || undefined,
    question: dataRecord.question || detailObject.question || argsObject.question || inputObject.question || undefined,
    message: dataRecord.message || detailObject.message || argsObject.message || inputObject.message || undefined,
    description: dataRecord.description || detailObject.description || undefined,
    questions,
    options,
    state: dataRecord.state || "running",
  };
};

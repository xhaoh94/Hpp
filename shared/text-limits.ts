/**
 * 文本截断上限。
 *
 * 只能给经过打包的 TS/TSX 模块用。`electron/plugin-backends/**` 下的 worker
 * `.mjs` 是被 `copyFileSync` 原样拷到 `out/main` 的，运行时没有本模块，
 * 那边的同名常量必须手动保持同步（文件内已注明）。
 */

/** 子 Agent 会话目录 slug 的最大长度。 */
export const MAX_SLUG_LENGTH = 80;

/** 子 Agent 模型池条目的展示名长度。 */
export const MAX_SUBAGENT_LABEL_LENGTH = 80;

/** 工具输出 / 进程事件详情的预览长度。 */
export const PROCESS_DETAIL_MAX_CHARS = 1200;
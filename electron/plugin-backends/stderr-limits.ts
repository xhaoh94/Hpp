/**
 * 子进程输出缓冲的统一上限。
 *
 * 三个 backend 都会把 worker 的 stderr 累积成 tail，再在退出/报错时
 * 截一段回给用户。以前这里是各写各的（4000 / 1500 / 2000），Claude 报错
 * 会比 Codex/Pi 少 500 字，排查时信息量不一致。
 */

/** stderr 保留的尾部字符数：够覆盖典型报错栈，又不会让内存无限增长。 */
export const STDERR_BUFFER_CHARS = 4000;

/** 报给用户的 stderr 摘要长度。 */
export const STDERR_DETAIL_CHARS = 2000;
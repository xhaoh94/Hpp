/**
 * 源码与工程资源文件：它们属于「改了什么」，由 diff 面板负责，永远不是产物。
 *
 * 这一层独立于产物扩展名白名单：模型即使调用 present_files 把改过的
 * .lua/.prefab 声明成交付物，也不能混进产物清单——presented 只豁免位置/
 * 临时目录限制，不豁免「这类文件根本不是交付物」的判断。
 *
 * 同时被 message-artifacts（产物归类）和 diff-summary（diff 面板可见性）
 * 使用，避免两处各维护一份扩展名表后逐渐分叉。
 */
const SOURCE_EXTENSIONS = new Set([
  // 编程语言
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "lua", "py", "rb", "php", "swift",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hxx", "cs", "java", "kt", "kts", "go", "rs", "scala",
  "dart", "m", "mm", "vue", "svelte", "astro", "sql", "proto", "graphql",
  // 样式与标记
  "css", "scss", "sass", "less", "styl", "xml", "xsl", "xsd",
  // 工程资源 / 配置 / 脚本
  "prefab", "unity", "asset", "meta", "fbx", "obj", "blend", "psd", "ai",
  "json", "jsonc", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "properties",
  "sh", "bash", "ps1", "bat", "cmd", "gradle", "groovy", "make", "mk", "dockerfile",
  "gitignore", "gitattributes", "editorconfig", "lock", "log",
]);

export const getFileExtension = (path: string) => {
  const match = /\.([a-z\d]+)$/i.exec(path);
  return match ? match[1].toLowerCase() : "";
};

export const isSourceFilePath = (path: string) =>
  SOURCE_EXTENSIONS.has(getFileExtension(path));
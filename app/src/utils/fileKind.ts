// 本地路径小工具：聊天流/胶囊/产物列表共用，判断能否内联预览。
// 只做展示层判断；真正的文件读取与打开由后端 preview_local_file / open_local_path 完成。

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "ico",
  "avif",
]);

const TEXT_EXTS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "log",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "vue",
  "svelte",
  "rs",
  "py",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "cxx",
  "hxx",
  "cs",
  "java",
  "kt",
  "kts",
  "go",
  "rb",
  "php",
  "swift",
  "m",
  "mm",
  "sh",
  "bash",
  "zsh",
  "bat",
  "cmd",
  "ps1",
  "sql",
  "gitignore",
  "env",
  "properties",
  "gradle",
  "cmake",
  "mk",
  "lua",
  "dart",
  "r",
  "pl",
  "scala",
  "asm",
  "s",
]);

/** 从任意路径取文件名（兼容 Windows 反斜杠与正斜杠） */
export function fileName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

/** 小写扩展名（不含点）；无扩展名返回空串 */
export function fileExt(p: string): string {
  const name = fileName(p);
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

export function isImagePath(p: string): boolean {
  return IMAGE_EXTS.has(fileExt(p));
}

export function isMarkdownPath(p: string): boolean {
  const ext = fileExt(p);
  return ext === "md" || ext === "markdown";
}

/** 文本/代码：可在只读面板里直接看，不用调起外部软件 */
export function isTextPath(p: string): boolean {
  return TEXT_EXTS.has(fileExt(p));
}

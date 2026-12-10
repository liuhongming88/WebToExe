import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { compileStyle, parse } from "@vue/compiler-sfc";
import { describe, expect, it, vi } from "vitest";

// I/O 重：遍历编译 src 下全部 .vue，277 文件并行下会超默认 5s（2026-12-10）——仅本文件放宽
vi.setConfig({ testTimeout: 60_000 });

const SRC = resolve(__dirname, "../src");

function vueFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return vueFiles(path);
    return entry.isFile() && entry.name.endsWith(".vue") ? [path] : [];
  });
}

describe("浅色主题 · scoped 全局选择器", () => {
  it("浅色画布令牌覆盖 surface-0，避免左栏黑底深字", () => {
    const tokens = readFileSync(resolve(SRC, "styles/tokens.css"), "utf8");
    const start = tokens.indexOf(':root[data-theme="light"]');
    const end = tokens.indexOf("开发者模式", start);
    const lightBlock = tokens.slice(start, end);
    expect(lightBlock).toMatch(/--surface-0:\s*#f7f7f5/);
  });

  it("编译后不能只匹配根节点，主题规则必须落到目标控件", () => {
    const offenders: string[] = [];
    for (const file of vueFiles(SRC)) {
      const { descriptor } = parse(readFileSync(file, "utf8"), { filename: file });
      descriptor.styles.forEach((style, index) => {
        if (!style.scoped || !style.content.includes(':global(:root[data-theme="light"])')) return;
        const result = compileStyle({
          source: style.content,
          filename: file,
          id: "data-v-theme-audit",
          scoped: true,
        });
        const selectors = result.code.match(/[^{}\s][^{}]*(?=\s*\{)/g) ?? [];
        selectors.forEach((selector) => {
          if (selector.trim() === ':root[data-theme="light"]') {
            offenders.push(`${relative(SRC, file)} style[${index}]`);
          }
        });
      });
    }
    expect(offenders).toEqual([]);
  });
});

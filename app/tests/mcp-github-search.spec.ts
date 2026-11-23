// MCP 推荐接入 GitHub 高星搜索（V8.5）契约：
// 只读发现（按 Star 排序、排除 awesome 清单），绝不自动执行仓库命令。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.cwd());
function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf8");
}

describe("MCP GitHub 高星搜索", () => {
  it("后端命令已实现并注册", () => {
    const skills = read("src-tauri/src/skills.rs");
    expect(skills).toContain("pub async fn search_mcp_repos");
    expect(skills).toContain("fn build_mcp_query");
    expect(skills).toContain('"mcp server"');
    // 过滤 awesome-* 清单，避免星高但不可运行的仓库霸榜
    expect(skills).toContain('starts_with("awesome")');

    const lib = read("src-tauri/src/lib.rs");
    expect(lib).toContain("skills::search_mcp_repos");
  });

  it("前端 API 与扩展中心已接线", () => {
    const api = read("src/api/modules/skills.ts");
    expect(api).toContain("searchMcpRepos");
    expect(api).toContain('"search_mcp_repos"');

    const hub = read("src/components/ExtensionHub.vue");
    expect(hub).toContain("searchMcpGithub");
    expect(hub).toContain("api.searchMcpRepos");
    expect(hub).toContain("GitHub 高星 MCP");
    expect(hub).toContain("fmtStars");
  });

  it("边界：只做发现，不自动执行任意仓库命令", () => {
    const hub = read("src/components/ExtensionHub.vue");
    // UI 必须明示不会自动接入/执行
    expect(hub).toContain("平台不会自动执行任意仓库命令");
    // 搜索结果只提供打开仓库，不应出现自动调用 apiToPlugin/mcpPresetInstall 的绑定
    const start = hub.indexOf("<!-- ---- GitHub 高星 MCP 发现");
    const end = hub.indexOf("<!-- ---- Tab · 接入新工具", start);
    expect(start).toBeGreaterThan(-1);
    const ghSection = hub.slice(start, end);
    expect(ghSection).not.toContain("mcpPresetInstall");
    expect(ghSection).not.toContain("apiToPlugin");
  });
});

import { describe, expect, it } from "vitest";
import { extractRepoUrl } from "../src/stores/devmode";

describe("远程仓库 URL 提取（开发者模式上下文注入）", () => {
  it("提取 GitHub / Gitee http(s) 链接", () => {
    expect(extractRepoUrl("帮我分析下 https://github.com/user/repo 这个仓库")).toBe(
      "https://github.com/user/repo",
    );
    expect(extractRepoUrl("看看 https://gitee.com/webtoexe/webtoexe 的代码")).toBe(
      "https://gitee.com/webtoexe/webtoexe",
    );
  });
  it("剥离尾部标点", () => {
    expect(extractRepoUrl("打开 https://github.com/a/b, 谢谢")).toBe("https://github.com/a/b");
  });
  it("无链接 / 非 http 返回 null", () => {
    expect(extractRepoUrl("帮我分析下这个项目")).toBeNull();
    expect(extractRepoUrl("ftp://example.com/x")).toBeNull();
    expect(extractRepoUrl("")).toBeNull();
  });
});

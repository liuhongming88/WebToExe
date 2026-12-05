import { describe, expect, it } from "vitest";
import { buildProjectRealityBlock, projectSkeletonBlock, type ProjectRealityInput } from "../src/stores/devmodePure";

describe("只读分析 · 项目骨架注入（真机 12-05 分析烧满 10 轮）", () => {
  it("按顶层目录降序给出源码计数，并声明不是完整文件树", () => {
    const block = projectSkeletonBlock(
      [
        { path: "app", files: 412 },
        { path: "agents", files: 120 },
        { path: ".", files: 3 },
      ],
      535,
    );
    expect(block).toContain("源码 535 个");
    expect(block).toContain("app/（412）");
    expect(block).toContain("根目录（3）");
    expect(block).toContain("不是完整文件树");
    expect(block).toContain("禁止逐个前缀试探");
    // 降序：app 必须在 agents 前面
    expect(block.indexOf("app/（412）")).toBeLessThan(block.indexOf("agents/（120）"));
  });

  it("没有目录统计时不注入空骨架", () => {
    expect(projectSkeletonBlock([], 0)).toBe("");
    expect(projectSkeletonBlock(null, 10)).toBe("");
  });

  it("超过 12 个目录时提示还有未列出的目录", () => {
    const dirs = Array.from({ length: 15 }, (_, i) => ({ path: `d${i}`, files: 20 - i }));
    const block = projectSkeletonBlock(dirs, 150);
    expect(block).toContain("另有 3 个目录未列出");
  });
});

describe("磁盘现状强制注入 · 根治「有代码却当空项目重写覆盖」（V6.4 场景 A'）", () => {
  const withCode: ProjectRealityInput = {
    exists: true,
    sourceFiles: 3,
    topEntries: 5,
    preview: ["src/game.cpp", "src/main.cpp", "hello.cpp"],
  };

  it("磁盘有代码时明确声明文件数量，禁止当作空项目", () => {
    const block = buildProjectRealityBlock(withCode, { modifying: false });
    expect(block).toContain("强制事实");
    expect(block).toContain("3 个源码文件");
    expect(block).toContain("禁止当作空项目重写覆盖");
    expect(block).toContain("src/game.cpp");
  });

  it("磁盘有代码且在修改任务中，强制 read_file + apply_patch，禁止整份覆盖", () => {
    const block = buildProjectRealityBlock(withCode, { modifying: true });
    expect(block).toContain("这是修改任务");
    expect(block).toContain("先 read_file");
    expect(block).toContain("apply_patch");
    expect(block).toContain("禁止 write_file 整份覆盖");
  });

  it("磁盘有代码的新建场景下，只在「在现有基础上改」时增量，允许全新项目", () => {
    const block = buildProjectRealityBlock(withCode, { modifying: false });
    expect(block).toContain("在现有代码上加东西");
    expect(block).toContain("只有用户明确要一个全新项目时才可从零新建");
  });

  it("空项目时如实声明 0 个源码文件，允许从零新建", () => {
    const empty: ProjectRealityInput = {
      exists: true,
      sourceFiles: 0,
      topEntries: 0,
      preview: [],
      reason: "目录为空",
    };
    const block = buildProjectRealityBlock(empty, { modifying: false });
    expect(block).toContain("0 个源码文件");
    expect(block).toContain("目录为空");
    expect(block).toContain("确为空项目，可从零新建");
    expect(block).not.toContain("禁止当作空项目重写覆盖");
  });

  it("probe 失败时降级为保守指令，绝不假设为空", () => {
    const block = buildProjectRealityBlock(null, { modifying: false });
    expect(block).toContain("未能获取项目体检信息");
    expect(block).toContain("禁止假设目录为空");
    expect(block).toContain("先 list_dir");
  });

  it("文件清单超过 30 条时截断，避免 prompt 膨胀", () => {
    const many: ProjectRealityInput = {
      exists: true,
      sourceFiles: 100,
      topEntries: 100,
      preview: Array.from({ length: 100 }, (_, i) => `src/f${i}.cpp`),
    };
    const block = buildProjectRealityBlock(many, { modifying: false });
    expect(block).toContain("100 个源码文件");
    expect(block).toContain("src/f0.cpp");
    expect(block).toContain("src/f29.cpp");
    expect(block).not.toContain("src/f30.cpp");
  });

  it("递归数量与 list_dir 顶层对不上时明示口径，禁止反复确认卡住生成（真机 12-05）", () => {
    const block = buildProjectRealityBlock(withCode, { modifying: false });
    expect(block).toContain("递归口径");
    expect(block).toContain("顶层条目（节选");
    expect(block).toContain("口径消歧（必读）");
    expect(block).toContain("不是文件丢失也不是信息矛盾");
    expect(block).toContain("禁止因此反复 list_dir / read_file 核实");
    expect(block).toContain("最多一次 list_dir + 一次 read_file");
  });

  it("新建产物时旧项目技术栈不同也不许停下核对", () => {
    const block = buildProjectRealityBlock(withCode, { modifying: false });
    expect(block).toContain("若用户明确要的是新产物");
    expect(block).toContain("即使磁盘旧文件技术栈不同");
    expect(block).toContain("直接按需求新建源码");
  });
});

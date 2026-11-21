// A 级命门写入守卫（前端半边）+ B 级变更台账的契约测试。
// 落盘层拦截在 Rust（write_guard.rs 单测覆盖），这里锁前端口径：
// ① 命门文件判定与 Rust 一致（含 .bak 豁免）；② read_file 记账才放行；
// ③ 变更清单必须能区分 写入 / 覆盖 / 追加，并带上备份文件名。
import { beforeEach, describe, expect, it } from "vitest";
import {
  changeSummary,
  guardedReadPaths,
  guardWarning,
  hasRead,
  isGuardFile,
  noteChange,
  noteRead,
  normalizeRel,
  peekChanges,
  resetWriteGuard,
  takeChangeSummary,
} from "../src/stores/writeGuard";

describe("命门写入守卫 · 前端半边", () => {
  beforeEach(() => resetWriteGuard());

  it("命门文件判定：项目入口 / 清单 / 构建配置命中，普通源码与 .bak 不命中", () => {
    expect(isGuardFile("src/main.cpp")).toBe(true);
    expect(isGuardFile("src\\main.py")).toBe(true);
    expect(isGuardFile("index.html")).toBe(true);
    expect(isGuardFile("src/index.html")).toBe(true);
    expect(isGuardFile("package.json")).toBe(true);
    expect(isGuardFile("Cargo.toml")).toBe(true);
    expect(isGuardFile("./src-tauri/tauri.conf.json")).toBe(true);
    // 例外的三类：备份自身、普通业务源码、空路径
    expect(isGuardFile("src/main.cpp.bak")).toBe(false);
    expect(isGuardFile("src/util.cpp")).toBe(false);
    expect(isGuardFile("")).toBe(false);
  });

  it("read_file 记账：读过才进清单，归一化后同一文件用不同写法也只记一次", () => {
    expect(hasRead("src/main.cpp")).toBe(false);
    noteRead("./src\\main.cpp");
    expect(hasRead("src/main.cpp")).toBe(true);
    expect(hasRead("SRC/main.cpp")).toBe(false); // 大小写敏感：与 Rust Path 口径一致
    noteRead("src/main.cpp");
    expect(guardedReadPaths()).toEqual(["src/main.cpp"]);
  });

  it("变更清单：区分 写入 / 覆盖 / 追加，覆盖项带备份文件名，取走后清空", () => {
    noteChange("tmp_l6_probe/hello.c", "create");
    noteChange("src/main.cpp", "overwrite", "src/main.cpp.bak");
    noteChange("docs/log.md", "append");
    const line = changeSummary();
    expect(line).toContain("本轮变更 3 项");
    expect(line).toContain("🟢 写入: tmp_l6_probe/hello.c");
    expect(line).toContain("🔴 覆盖: src/main.cpp");
    expect(line).toContain("备份 main.cpp.bak");
    expect(line).toContain("🟡 追加: docs/log.md");
    // 同一文件先新建后覆盖 → 语义升级为「覆盖」，不重复列两次
    expect(takeChangeSummary()).toBe(line);
    expect(peekChanges()).toEqual([]);
    expect(changeSummary()).toContain("0 项");
  });

  it("同一文件重复写只留一条，备份取最新一次", () => {
    noteChange("src/main.cpp", "overwrite", "round-1/main.cpp.bak");
    noteChange("src/main.cpp", "overwrite", "round-2/main.cpp.bak");
    const rows = peekChanges();
    expect(rows.length).toBe(1);
    expect(rows[0].backup).toContain("round-2");
  });

  it("命门覆盖警告文案必须点名文件与备份", () => {
    expect(guardWarning("src/main.cpp", "src/main.cpp.bak")).toContain("src/main.cpp");
    expect(guardWarning("src/main.cpp", "src/main.cpp.bak")).toContain("main.cpp.bak");
    expect(guardWarning("package.json", null)).toContain("快照可回滚");
  });

  it("路径归一化：去 ./、反斜杠转正、去首尾斜杠", () => {
    expect(normalizeRel(".\\src\\main.cpp")).toBe("src/main.cpp");
    expect(normalizeRel("/src/main.cpp/")).toBe("src/main.cpp");
  });
});

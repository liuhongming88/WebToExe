// P0-4 编辑器多标签 store：开关、脏标记、重命名/删除批处理。
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useEditorTabsStore } from "../src/stores/editorTabs";

describe("editorTabs · P0-4 多标签", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("open：去重、激活并递增切换信号，路径统一为正斜杠", () => {
    const s = useEditorTabsStore();
    s.open("src\\a.cpp", "A");
    expect(s.tabs).toHaveLength(1);
    expect(s.tabs[0].path).toBe("src/a.cpp");
    expect(s.active).toBe("src/a.cpp");
    const seq = s.switchSeq;

    // 重复打开同文件不新增标签，但仍重新激活
    s.open("src/a.cpp", "A2");
    expect(s.tabs).toHaveLength(1);
    expect(s.switchSeq).toBe(seq + 1);
  });

  it("activate：未打开的路径忽略，已打开则切换", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.open("src/b.cpp", "B");
    expect(s.active).toBe("src/b.cpp");

    const seq = s.switchSeq;
    s.activate("src/none.cpp");
    expect(s.active).toBe("src/b.cpp");
    expect(s.switchSeq).toBe(seq);

    s.activate("src/a.cpp");
    expect(s.active).toBe("src/a.cpp");
    expect(s.switchSeq).toBe(seq + 1);
  });

  it("setDirty / dirtyCount / isDirty", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.open("src/b.cpp", "B");
    expect(s.dirtyCount).toBe(0);

    s.setDirty("src/a.cpp", true);
    expect(s.isDirty("src/a.cpp")).toBe(true);
    expect(s.dirtyCount).toBe(1);

    s.setDirty("src/a.cpp", false);
    expect(s.dirtyCount).toBe(0);
  });

  it("close：关闭当前标签后回落到相邻标签，并返回新激活路径", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.open("src/b.cpp", "B");
    s.open("src/c.cpp", "C");

    const next = s.close("src/c.cpp");
    expect(next).toBe("src/b.cpp");
    expect(s.active).toBe("src/b.cpp");
    expect(s.tabs.map((t) => t.path)).toEqual(["src/a.cpp", "src/b.cpp"]);

    // 关闭非当前标签不影响激活
    expect(s.close("src/a.cpp")).toBe("src/b.cpp");
    expect(s.active).toBe("src/b.cpp");
  });

  it("reload：发重载信号并写入待载入内容", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    const seq = s.reloadSeq;
    s.reload("src/a.cpp", "A-from-disk");
    expect(s.reloadSeq).toBe(seq + 1);
    expect(s.pendingCode).toBe("A-from-disk");
  });

  it("remap：目录重命名批量改子路径并记录重键信号", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.open("src/sub/x.cpp", "X");
    s.open("other/y.cpp", "Y");
    s.activate("src/sub/x.cpp");

    s.remap("src", "lib", true);
    expect(s.tabs.map((t) => t.path)).toEqual(["lib/a.cpp", "lib/sub/x.cpp", "other/y.cpp"]);
    expect(s.active).toBe("lib/sub/x.cpp");
    expect(s.remapFrom).toBe("src");
    expect(s.remapTo).toBe("lib");
    expect(s.remapIsDir).toBe(true);
    expect(s.remapSeq).toBe(1);
  });

  it("closeUnder：删除目录关闭其下所有标签并回落激活", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.open("src/sub/x.cpp", "X");
    s.open("other/y.cpp", "Y");
    s.activate("src/sub/x.cpp");

    s.closeUnder("src", true);
    expect(s.tabs.map((t) => t.path)).toEqual(["other/y.cpp"]);
    expect(s.active).toBe("other/y.cpp");
  });

  it("reset：清空全部状态与信号", () => {
    const s = useEditorTabsStore();
    s.open("src/a.cpp", "A");
    s.setDirty("src/a.cpp", true);
    s.reset();
    expect(s.tabs).toHaveLength(0);
    expect(s.active).toBe("");
    expect(s.switchSeq).toBe(0);
    expect(s.reloadSeq).toBe(0);
    expect(s.remapSeq).toBe(0);
    expect(s.pendingCode).toBe("");
  });
});

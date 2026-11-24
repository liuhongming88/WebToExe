/**
 * V9.0 P0 · 删除意图守卫（工具准入层）
 *
 * 对应验收要求：输入「删除某个特定文件」时，必须且只能走删除工具；若走到写工具即判红。
 * 后端侧由 `orchestrator::execute_action_guarded` 在动作执行前 fail-closed
 * （`DELETE_INTENT_FORBID_WRITE`，见 orchestrator::tests::delete_intent_blocks_write_file_and_apply_patch）；
 * 本用例守住前端工具清单这一侧：删除工具必须在册且带隔离/确认契约，写工具不得自我宣称可当删除用。
 */
import { describe, it, expect } from "vitest";
import { getTool, riskOfTool } from "../src/stores/toolRegistry";

describe("删除意图守卫（V9.0 P0）", () => {
  it("删除需求必须命中 delete_entry，且带隔离 + confirm 双重契约", () => {
    const del = getTool("delete_entry");
    expect(del, "delete_entry 必须在工具清单里，否则删除需求无法落地").toBeTruthy();
    expect(del!.description).toContain("隔离");
    expect(del!.description).toContain("confirm");
    expect(riskOfTool("delete_entry")).toBe("high");
  });

  it("写工具不得被当成删除路径（写工具描述里不允许出现删除语义）", () => {
    const writeNames = ["write_file", "write_text", "apply_patch", "patch_file"];
    const writes = writeNames
      .map((n) => getTool(n))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(w.description).not.toMatch(/用于删除|删除文件用|删除目录用/);
    }
  });
});

// 契约测试卫生门禁（棘轮：只减不增）。
//
// 存量测试里有一批「读源码断言实现细节」的写法（`toContain("const xxx = ...")`），
// 它们随重构改名而无意义地红，最终逼人把断言越改越松。规矩见 AGENTS.md §5：
// 断言只落在行为面（用户可见文案 / 导出符号 / 协议字段 / 调用顺序）。
// 本门禁不允许新增这类写法；存量按文件基线锁定，改干净一个就从基线删一个。
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scanContractSource } from "../src/utils/contractTestHygiene";

/** 存量基线：文件名 → 允许的违规条数。**只能减，不能加**。 */
const BASELINE: Record<string, number> = {
  // 桥接脚本 src-tauri/scripts/web_ai_bridge.js 无法被 vitest 导入，
  // 「发送基线 / sendSettled / 回复增长抑制」只能靠源码文本锁定（后续抽模块后应清零）。
  "rpa-false-failure.spec.ts": 5,
  // Rust 侧聚合逻辑无跨语言测试通道，只能锁表达式文本。
  "token-radar.spec.ts": 5,
  // 剩余：specBlock 清空分支的表达式文本。
  "lite-protocol.spec.ts": 1,
};

const TESTS_DIR = resolve(__dirname);
const SELF = "contract-test-hygiene.spec.ts";

/** 扫描 tests 目录，返回「文件名 → 违规条数」（排除本门禁自身）。 */
function inspectTests(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const file of readdirSync(TESTS_DIR)) {
    if (!file.endsWith(".spec.ts") || file === SELF) continue;
    const src = readFileSync(resolve(TESTS_DIR, file), "utf8");
    const n = scanContractSource(src).length;
    if (n > 0) out[file] = n;
  }
  return out;
}

describe("契约测试卫生门禁", () => {
  it("不得新增绑定实现细节的断言（基线只减不增）", () => {
    const actual = inspectTests();
    const over = Object.entries(actual).filter(([file, n]) => n > (BASELINE[file] ?? 0));
    const detail = over
      .map(([file, n]) => `${file}: ${n} 条（基线 ${BASELINE[file] ?? 0}）`)
      .join("\n");
    expect(
      over,
      `以下文件新增了绑定局部变量名/控制流文本的断言，请改断言行为面（文案/导出符号/字段/顺序）：\n${detail}`,
    ).toEqual([]);
  });

  it("基线里的文件必须仍有违规（改干净就删基线，防止棘轮空转）", () => {
    const actual = inspectTests();
    const stale = Object.keys(BASELINE).filter((f) => (actual[f] ?? 0) === 0);
    expect(stale, `这些文件已无违规，请从 BASELINE 删除：${stale.join(", ")}`).toEqual([]);
  });

  it("扫描器只认实现细节，不误伤行为面断言", () => {
    const bad = [
      'expect(src).toContain("const merged = `${a}\\n${b}`");',
      'expect(src).toContain("let settled = false");',
      'expect(src).toContain("if (settled) return;");',
    ];
    const good = [
      'expect(src).toContain("const RADAR_SOURCES");',
      'expect(src).toContain("已派发（总控已接管，完成结果见总控执行记录）");',
      'expect(src).toContain("normalizeTab(id)");',
      'expect(src).not.toContain("const dev = 1");',
    ];
    expect(scanContractSource(bad.join("\n"))).toHaveLength(3);
    expect(scanContractSource(good.join("\n"))).toHaveLength(0);
  });
});

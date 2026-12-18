// 契约测试卫生检查（纯函数，可单测）。
//
// 背景：`app/tests/` 里有大量「读源码再断言字符串」的契约测试。这类测试本身没错，
// 但断言一旦落在**实现内部的局部变量名 / 控制流文本**上，就成了「改名即红」的假失败：
// 重构把 `const target` 换成 `const tab` 这种无害改动，会连带红一片，最后逼人把断言改得更松。
//
// 所以只锁「行为面」：用户可见文案、导出符号/函数名、协议字段名、调用顺序。
// 本模块只负责识别违规写法，基线棘轮与门禁在 `tests/contract-test-hygiene.spec.ts`。

/** 违规类型：绑定局部声明名 / 绑定控制流文本 */
export type ViolationKind = "local-decl" | "control-flow";

export interface ContractTestViolation {
  /** 行号（1 起） */
  line: number;
  kind: ViolationKind;
  /** 该行原文（去首尾空白，便于定位） */
  source: string;
}

/**
 * `toContain("const xxx = ...")` 这类：断言实现内部的局部声明 + 初始化表达式。
 *
 * 只认「带初始化的声明」：`toContain("const RADAR_SOURCES")` 这类纯符号名属于模块配置面
 * （等价于导出符号），改名本就要同步改文档与调用点，不算假失败，故不在此列。
 * `not.toContain(...)` 也不算：负断言锁的是「旧写法必须不存在」，改名后恒真、不会假失败。
 */
const LOCAL_DECL =
  /(?<!not)\.(?:toContain|toMatch)\(\s*["'`]\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=(?!>)/;
/** `toContain("if (...)")` 这类：断言控制流文本，同样一改就红 */
const CONTROL_FLOW = /(?<!not)\.(?:toContain|toMatch)\(\s*["'`]\s*if\s*\(/;

/** 扫描一段测试源码，返回所有绑定实现细节的断言（纯函数，可单测）。 */
export function scanContractSource(src: string): ContractTestViolation[] {
  const out: ContractTestViolation[] = [];
  src.split(/\r?\n/).forEach((line, i) => {
    const kind: ViolationKind | null = LOCAL_DECL.test(line)
      ? "local-decl"
      : CONTROL_FLOW.test(line)
        ? "control-flow"
        : null;
    if (kind) out.push({ line: i + 1, kind, source: line.trim() });
  });
  return out;
}

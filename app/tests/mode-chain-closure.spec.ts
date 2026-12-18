// 2026-11-28 三模式完整链路闭环的回归锁（源码契约）。
// 刘总口径：
//   1. 儿童 / 专业模式必须「网页 AI 最终兜底」，不许以「没结果」收场；
//   2. 开发者模式 API 兜底（工具闭环失败 → 纯 API 流水线）；
//   3. UI 必须有专业模式入口（此前只剩儿童一档、关掉强制落开发者终端，专业工作台无入口）；
//   4. 儿童模式按钮对应功能必须真实落地（API 命令均有 Rust 实现）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const MODE = "../src/components/common/ModeSwitch.vue";
const TITLEBAR = "../src/components/layout/TitleBar.vue";
const KID = "../src/components/kid/KidHome.vue";
const AGENT = "../src/stores/agent.ts";
const DEVMODE = "../src/stores/devmode.ts";
const PROMPTS = "../src/stores/agentPrompts.ts";
const EMPLOYEE = "../src/stores/employee.ts";
const MAIN = "../src/main.ts";
const TEAMPANEL = "../src/components/hub/TeamPanel.vue";

describe("三档模式切换 · 专业模式入口恢复", () => {
  it("ModeSwitch 三档齐全：kid / pro / dev 都能选，进专业会恢复网页会话形态", () => {
    const src = read(MODE);
    expect(src).toContain("select('kid')");
    expect(src).toContain("select('pro')");
    expect(src).toContain("select('dev')");
    // 专业 = 退儿童 + 退终端 + 会话切回聊天（网页 AI 工作台露出）
    expect(src).toMatch(/dev\.setEnabled\(false\);\s*\n\s*if \(!session\.isChat\) session\.setMode\("chat"\)/);
    // 不再存在「关掉儿童强制进开发者终端」的旧逻辑
    expect(src).not.toContain("if (!dev.enabled) dev.setEnabled(true)");
  });

  it("标题栏常驻三档切换（儿童态也可见），不再有强制回终端的单独退出键", () => {
    const tb = read(TITLEBAR);
    expect(tb).toContain('<ModeSwitch class="tb-kid" variant="single"');
    expect(tb).not.toContain('v-if="!kid.enabled" class="tb-kid"');
    expect(tb).not.toContain("exitKid");
    expect(tb).not.toContain("tb-exit");
  });
});

describe("儿童模式 · API 失败 → 网页 AI 最终兜底", () => {
  it("dispatch 在 API 兜底失败后转三模式最终兜底（儿童=网页 AI 出码 → RPA 抓取 → 编译），两路皆败才如实告知", () => {
    const src = read(KID);
    // 只按「兜底文案 + 出现顺序」锁契约，不绑实参变量名（指令可能被知识主题等包装）
    const apiAt = src.indexOf('"儿童模式：API 通道直出游戏"');
    const webAt = src.indexOf('"儿童模式：网页 AI 最终兜底"');
    expect(apiAt).toBeGreaterThan(-1);
    expect(webAt).toBeGreaterThan(apiAt);
    // 网页兜底成功同样清空输入框；失败才置 failed
    expect(src).toMatch(/if \(webOk\) \{\s*\n\s*draft\.value = "";\s*\n\s*return;\s*\n\s*\}/);
    expect(src).toContain("API 和网页 AI 都试过了");
  });
});

describe("专业模式 · 网页通道走尽不许「没结果」", () => {
  it("routeAndSend 终局兜底强制走三模式最终兜底（不再卡设置页开关）", () => {
    const src = read(AGENT);
    const hits = src.match(/finalFallback\(text, reason, \{ force: true \}\)/g) ?? [];
    expect(hits.length).toBe(2);
  });

  it("输入框失效终局 / 空转上限 / 站点走尽 / 截断 / 轮次上限 都有三模式最终兜底", () => {
    const src = read(AGENT);
    // 输入框失效：不再以 apiFallbackEnabled 为闸门
    expect(src).toMatch(/handleInputMissingFinal[\s\S]{0,400}finalFallback\(this\.originalRequirement, reason, \{ force: true \}\)/);
    // 站点走尽统一收口
    expect(src).toContain("async webExhaustedFallback(reason: string)");
    expect(src).toContain('void this.webExhaustedFallback("连续 3 次强制抓取无代码")');
    // 空转上限：停抓取后强制兜底
    expect(src).toMatch(/guardNoProgress\(\)[\s\S]{0,900}finalFallback\(this\.originalRequirement, msg, \{ force: true \}\)/);
    // 截断与轮次上限
    expect(src).toContain('finalFallback(this.originalRequirement, "API 输出被截断（max_tokens 不足）", { force: true })');
    expect(src).toMatch(/finalFallback\(this\.originalRequirement, `网页已重试 \$\{this\.maxRounds\} 轮仍未拿到代码`, \{ force: true \}\)/);
  });
});

describe("开发者模式 · API 兜底链", () => {
  it("工具闭环未完成 → 回退纯 API 流水线 generate（brain.rs 动态语言兜底）", () => {
    const src = read(DEVMODE);
    expect(src).toMatch(/工具闭环未完成[\s\S]{0,260}await this\.generate\(req\)/);
  });
});

describe("三模式最终兜底 · finalFallback 按模式分流（V9.0.2 真链路）", () => {
  it("finalFallback 存在且按平台分流：开发者→API 兜底，儿童/专业→网页 AI（routeAndSend）", () => {
    const src = read(AGENT);
    expect(src).toContain("async finalFallback(");
    expect(src).toMatch(/platform === "developer"[\s\S]{0,120}return this\.fallbackToApi\(req, reason, opts\)/);
    // 儿童/专业：不再直接「没结果」，把需求送回网页 AI 流水线（busy 防重入闸 → routeAndSend）
    expect(src).toMatch(/if \(this\.finalFallbackBusy \|\| this\.apiFallbackBusy\) return false[\s\S]{0,300}const ok = await this\.routeAndSend\(req\)/);
    expect(src).toMatch(/platform: "developer" \| "kid" \| "professional"/);
  });

  it("finalFallbackBusy 防重入：已兜底进行中不再二次触发", () => {
    const src = read(AGENT);
    expect(src).toContain("finalFallbackBusy: false");
    expect(src).toMatch(/if \(this\.finalFallbackBusy \|\| this\.apiFallbackBusy\) return false/);
  });
});

describe("游戏技能接入儿童板块 · 网页首轮注入技能知识库（V9.0.2）", () => {
  it("liteProtocol 极简分支：儿童模式注入 skillBlock（kid_game_ui 全文），专业保持极简", () => {
    const src = read(PROMPTS);
    const start = src.indexOf("function liteProtocol(");
    const seg = src.slice(start, src.indexOf("export function systemProtocol(", start));
    // 儿童极简分支：kidSkill（skillBlock）在 compileConstraint 之前，最高优先级
    expect(seg).toMatch(
      /isPlainWebMode\(\)[\s\S]{0,300}const kidSkill = useKidmodeStore\(\)\.enabled \? skillBlock\(\) : ""/,
    );
    expect(seg).toMatch(/return \[\s*\n\s*kidSkill,\s*\n\s*compileConstraintBlock\(language\)/);
    // 马卡龙风视觉规则仍然保留
    expect(seg).toContain("kidStyleRule(language)");
  });
});

describe("专家技能落地闭环 · 派发前挂载声明技能（V9.0.2）", () => {
  it("routeEmployee 专家分支调用 mountExpertSkill 挂载技能知识库", () => {
    const src = read(EMPLOYEE);
    // 专家派发前先挂载技能
    expect(src).toMatch(
      /if \(emp\.kind === "expert"\)[\s\S]{0,600}const mounted = await this\.mountExpertSkill\(emp\)/,
    );
  });

  it("mountExpertSkill 取声明主技能并 select（manual 锁定 → skillBlock 生效）", () => {
    const src = read(EMPLOYEE);
    expect(src).toContain("async mountExpertSkill(emp: EmployeeMeta)");
    // 取专家声明的第一个非空技能
    expect(src).toContain('emp.skills?.map((s) => (s || "").trim()).find((s) => s)');
    // 技能库无此项不挂载（防把派发绑到不存在技能）
    expect(src).toMatch(/if \(!skills\.list\.some\(\(s\) => s\.name === primary\)\) return "";/);
    // manual 锁定 + remember=false（不污染用户偏好），select 后 skillBlock 注入知识库
    expect(src).toMatch(/async mountExpertSkill[\s\S]{0,600}await skills\.select\(primary, false\)/);
  });
});

describe("专家召唤台回执 · 显示真实编译验证结果（断点2 修复）", () => {
  it("summonExpert 派发后调用 trackExpertOutcome 跟踪终态", () => {
    const src = read(TEAMPANEL);
    expect(src).toContain("async function summonExpert()");
    expect(src).toMatch(/const receipt = await employee\.dispatchExpert[\s\S]{0,200}void trackExpertOutcome\(receipt\)/);
  });

  it("trackExpertOutcome 按 agent.phase 终态落结果（success→✔ / failed→✘），token 防过期回写", () => {
    const src = read(TEAMPANEL);
    expect(src).toContain("async function trackExpertOutcome(receipt: string)");
    expect(src).toContain("expertOutcomeToken");
    expect(src).toMatch(/if \(ph === "success" \|\| ph === "failed"\)/);
    expect(src).toContain("编译验证通过");
    expect(src).toContain("未通过：");
    // 卸载即放弃在途跟踪，防止卸载后回写
    expect(src).toMatch(/onBeforeUnmount\(\(\) => \{[\s\S]{0,120}expertOutcomeToken \+= 1/);
  });
});

describe("远程协同保留员工/专家身份（断点4 修复）", () => {
  it("employee 提供 prepareRemoteDispatch：按 id/别名/名称匹配专家，注入 persona+挂载技能", () => {
    const src = read(EMPLOYEE);
    expect(src).toContain("async prepareRemoteDispatch(empId: string, task: string)");
    expect(src).toContain("emp.kind !== \"expert\"");
    expect(src).toMatch(/prepareRemoteDispatch[\s\S]{0,700}await this\.mountExpertSkill\(emp\)/);
    expect(src).toMatch(/return persona \? `【专家模式[^`]*\$\{emp\.name\}】\$\{persona\}[^`]*【任务】\$\{task\}` : task;/);
  });

  it("main.ts remote://task 使用 prepareRemoteDispatch 保留远程专家身份（不再退化普通派发）", () => {
    const src = read(MAIN);
    expect(src).toContain('useEmployeeStore(pinia).prepareRemoteDispatch(empId, prompt)');
    // 远程任务从 payload.employee 取员工标识（协议字段名是稳定面）
    expect(src).toContain("p?.employee");
  });
});
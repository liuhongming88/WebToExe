// 模块四之后修 P0-1：DevTerminal 流式渲染改为 100ms 批量合并。
// 这里锁住 store 侧的可观察契约：token 级 appendStream 绝不能立刻改响应式 lines；
// 定时器 flush 后才能一次性看到合并结果；log() 触发时要先冲掉尾巴再 push 新行。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useDevmodeStore, REASON_MARK } from "../src/stores/devmode";
import { useLogStore } from "../src/stores/log";

describe("devmode 流式渲染批量合并（P0-1）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });

  it("多条 SSE 增量在 flush 前不改变响应式 lines", () => {
    const dev = useDevmodeStore();
    dev.appendStream("he");
    dev.appendStream("ll");
    dev.appendStream("o");
    expect(dev.lines.length).toBe(0);
    expect(dev.streamCount).toBe(0);
    vi.advanceTimersByTime(150);
    expect(dev.lines.length).toBe(1);
    expect(dev.lines[0].text).toBe("hello");
    expect(dev.streamCount).toBe(5);
  });

  it("flush 之后新一批增量继续走定时器，不会丢失", () => {
    const dev = useDevmodeStore();
    dev.appendStream("A");
    vi.advanceTimersByTime(150);
    dev.appendStream("B");
    dev.appendStream("C");
    // 已 flush 的行内容仍为 "A"
    expect(dev.lines[0].text).toBe("A");
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toBe("ABC");
  });

  it("通道降级/重试会清掉上一通道残留的思考缓冲，不拼接两遍（P3）", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    // 思考增量用哨兵前缀进入 reason 缓冲（未到 100ms 的 flush 时机会留在缓冲里）
    dev.appendStream(`${REASON_MARK}旧通道的思考残片`);
    expect(dev.lines.filter((l) => l.kind === "reason").length).toBe(0);

    // 主通道失败 → 降级：半截正文与思考缓冲都必须丢弃
    dev.onFallback("主通道 402", "402", "余额不足");
    expect(dev.lines.filter((l) => l.kind === "reason").length).toBe(0);

    // 新通道正常输出：任何一次 flush 都不应把旧思考残片带出来
    dev.appendStream("新通道回复");
    vi.advanceTimersByTime(300);
    const text = dev.lines.map((l) => l.text).join("\n");
    expect(text).not.toContain("旧通道的思考残片");
    expect(text).toContain("新通道回复");
  });

  it("断流自动重试时丢弃前半截，同一回答不会在终端出现两遍", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream("你好，有什么需要帮忙的？");
    vi.advanceTimersByTime(150);
    expect(dev.lines.filter((l) => l.kind === "stream").length).toBe(1);

    // 网关断流后自动重试：前半截必须整行丢弃并清空缓冲
    dev.onWarn("流式读取中断，正在自动重试（1/2）…");
    expect(dev.lines.filter((l) => l.kind === "stream").length).toBe(0);
    expect(dev.streamCount).toBe(0);

    // 重试全文只落一行，不接在半截后面
    dev.appendStream("你好，有什么需要帮忙的？");
    vi.advanceTimersByTime(150);
    const streams = dev.lines.filter((l) => l.kind === "stream");
    expect(streams.length).toBe(1);
    expect(streams[0].text).toBe("你好，有什么需要帮忙的？");
  });

  it("系统状态（[CHAT]/[SYS]/ok）同步到右侧日志，中间只保留聊天内容", () => {
    const dev = useDevmodeStore();
    const logs = useLogStore();
    dev.log("ok", "[CHAT] 已回复，本轮未生成代码，也未触发编译");
    dev.log("sys", "[SYS] 状态：等待中");
    const texts = logs.entries.map((e) => e.text);
    expect(texts).toContain("[CHAT] 已回复，本轮未生成代码，也未触发编译");
    expect(texts).toContain("[SYS] 状态：等待中");
  });

  it("同一任务多轮重吐计划时只打印变化，计划 1 / 步骤 1 不再重复三遍", () => {
    const dev = useDevmodeStore();
    const plan = (items: Array<{ title: string; status: string }>) =>
      "```plan\n" + JSON.stringify(items) + "\n```";

    dev.beginStreamTurn();
    dev.appendStream(plan([{ title: "项目扫描", status: "doing" }]));
    vi.advanceTimersByTime(150);

    // 第二轮模型把整份计划原样重吐：不得再打一遍
    dev.beginStreamTurn();
    dev.appendStream(plan([{ title: "项目扫描", status: "doing" }]));
    vi.advanceTimersByTime(150);
    const first = dev.lines.map((l) => l.text).join("\n");
    expect((first.match(/⇒ 计划 1：项目扫描/g) ?? []).length).toBe(1);
    expect(first).not.toContain("步骤 1");

    // 第三轮状态真正变化 + 新增步骤：只输出变化
    dev.beginStreamTurn();
    dev.appendStream(
      plan([
        { title: "项目扫描", status: "done" },
        { title: "写代码", status: "pending" },
      ]),
    );
    vi.advanceTimersByTime(150);
    const all = dev.lines.map((l) => l.text).join("\n");
    expect((all.match(/⇒ 步骤 1：已完成/g) ?? []).length).toBe(1);
    expect((all.match(/⇒ 计划 2：写代码/g) ?? []).length).toBe(1);
    expect((all.match(/⇒ 计划 1：项目扫描/g) ?? []).length).toBe(1);
  });

  it("log() 前必须先把 pendingBuf 冲进当前 stream 行", () => {
    const dev = useDevmodeStore();
    dev.appendStream("pending");
    dev.log("sys", "[DONE]");
    // 顺序：stream 行（含 pending）先落，再是新 sys 行
    expect(dev.lines.length).toBe(2);
    expect(dev.lines[0].kind).toBe("stream");
    expect(dev.lines[0].text).toBe("pending");
    expect(dev.lines[1].kind).toBe("sys");
    expect(dev.lines[1].text).toBe("[DONE]");
  });

  it("MAX_STREAM_CHARS 之后的增量静默丢弃", () => {
    const dev = useDevmodeStore();
    // 20000 字符上限：先冲 20000，再冲任何尾巴都应丢弃
    dev.appendStream("x".repeat(20000));
    vi.advanceTimersByTime(150);
    expect(dev.streamCount).toBe(20000);
    const snapshot = dev.lines[0].text.length;
    dev.appendStream("should be dropped");
    vi.advanceTimersByTime(150);
    // 截断提示行会额外添加；正文本身不应继续变长
    expect(dev.lines[0].text.startsWith("x".repeat(20000))).toBe(true);
    expect(dev.lines[0].text.length).toBeLessThanOrEqual(snapshot + 40);
  });

  it("clear() 取消挂起的 flush 定时器并重置 pendingBuf", () => {
    const dev = useDevmodeStore();
    dev.appendStream("pending");
    dev.clear();
    vi.advanceTimersByTime(200);
    expect(dev.lines.length).toBe(0);
    expect(dev.streamIndex).toBe(-1);
  });

  it("计划阶段也要有东西往外冒：plan 里的 step 标题逐条打印", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream('```plan\n{"version":1,"steps":[{"id":"s1","title":"读取入口"');
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toContain("⇒ 计划 1：读取入口");
    dev.appendStream(',{"id":"s2","title":"写计算器"}');
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toContain("⇒ 计划 2：写计算器");
    // 同一条标题重复到达不重复打印
    dev.appendStream(']}');
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text.match(/⇒ 计划/g)?.length).toBe(2);
  });

  it("计划围栏不进终端；代码本体（code=true）绕过围栏过滤直接滚出来", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    // 第一轮：模型先吐协议计划（围栏未闭合时终端不显示）
    dev.appendStream("```plan\n{\"steps\":[");
    vi.advanceTimersByTime(150);
    // 协议 JSON 不进终端（此时还没有 step 标题，什么都不该滚动）
    expect(dev.lines.length).toBe(0);
    // 计划闭合 + 正文：只有正文可见
    dev.appendStream("]}\n```\n正在生成计算器");
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text.trim()).toBe("正在生成计算器");
    // write_file 参数里的代码：code=true，不过滤，继续往上滚
    dev.appendStream("int main(){", true);
    dev.appendStream("return 0;}", true);
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toContain("int main(){");
    expect(dev.lines[0].text).toContain("return 0;}");
  });

  it("思考链（reasoning）走独立 reason 块，不混进正文流、也不进计划过滤", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    // 后端带哨兵前缀的思考增量：不走 streamRaw / 围栏过滤，直接进 reason 块
    dev.appendStream(`${REASON_MARK}先想一下`);
    dev.appendStream(`${REASON_MARK}再验算`);
    vi.advanceTimersByTime(150);
    expect(dev.lines.length).toBe(1);
    expect(dev.lines[0].kind).toBe("reason");
    expect(dev.lines[0].text).toBe("先想一下再验算");
    // 正文到达：另起一条 stream 行，与思考块分开
    dev.appendStream("最终答案");
    vi.advanceTimersByTime(150);
    expect(dev.lines.length).toBe(2);
    expect(dev.lines[1].kind).toBe("stream");
    expect(dev.lines[1].text).toBe("最终答案");
    // 下一轮思考必须新起一块（不复用上一轮的思考行）
    dev.beginStreamTurn();
    dev.appendStream(`${REASON_MARK}第二轮思考`);
    vi.advanceTimersByTime(150);
    expect(dev.lines[dev.lines.length - 1].kind).toBe("reason");
    expect(dev.lines[dev.lines.length - 1].text).toBe("第二轮思考");
  });

  it("DevLine 稳定 id：log + splice 后前 N 行 id 保持单调递增", () => {
    const dev = useDevmodeStore();
    for (let i = 0; i < 300; i++) dev.log("sys", `L${i}`);
    // MAX_LINES=260 会 splice 前面 40 行，剩下的 id 应仍是原 41..300 单调
    const ids = dev.lines.map((l) => l.id);
    expect(ids.length).toBe(260);
    expect(ids[0]).toBeGreaterThan(0);
    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBe(ids[i - 1] + 1);
  });

  it("跨轮重置：新一轮 beginStreamTurn 后计划从头编号，上一轮的计数不会把 step 1 吞掉", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream('```plan\n{"steps":[{"title":"A1"},{"title":"A2"}]}\n```');
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toContain("⇒ 计划 1：A1");
    expect(dev.lines[0].text).toContain("⇒ 计划 2：A2");
    // 第二轮（工具调用后模型再吐一份计划）：编号必须从 1 重新开始，不能接着第 3 条打
    dev.beginStreamTurn();
    dev.appendStream('```plan\n{"steps":[{"title":"B1"}]}\n```');
    vi.advanceTimersByTime(150);
    const text = dev.lines.map((l) => l.text).join("\n");
    expect(text).toContain("⇒ 计划 1：B1");
    expect(text).not.toContain("⇒ 计划 3：B1");
  });

  it("代码流不污染围栏解析：code=true 的正文不写进 streamRaw，随后的 ```plan 照样剥干净", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    // 先来一段写文件的代码（code=true，直出）
    dev.appendStream("// file: main.cpp\nint main(){return 0;}", true);
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text).toContain("int main(){return 0;}");
    // 再吐带围栏的正文：围栏必须被剥掉，而且不能被前面那段代码干扰成「半截围栏」
    dev.appendStream('```plan\n{"steps":[{"title":"补测试"}]}\n```\n正文来了');
    vi.advanceTimersByTime(150);
    const text = dev.lines[0].text;
    expect(text).toContain("⇒ 计划 1：补测试");
    expect(text).toContain("正文来了");
    expect(text).not.toContain("```plan");
  });

  it("忙碌提示分档：首 token 前是「深度思考」，正文或代码一到立刻转「极速生成」", () => {    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    // 只有计划围栏、终端还没滚出正文：属于「在读上下文/出计划」，不能谎报极速生成
    dev.appendStream('```plan\n{"steps":[{"title":"读入口"}]');
    vi.advanceTimersByTime(150);
    expect(dev.streamSeenText).toBe(false);
    // 正文到 → 切档
    dev.appendStream('}\n```\n开始写代码');
    vi.advanceTimersByTime(150);
    expect(dev.streamSeenText).toBe(true);
    // 新一轮重置回「深度思考」
    dev.beginStreamTurn();
    expect(dev.streamSeenText).toBe(false);
    // 纯代码流（code=true）也算看得见的输出
    dev.appendStream("int x;", true);
    vi.advanceTimersByTime(150);
    expect(dev.streamSeenText).toBe(true);
  });

  // -------------------------------------------------------------------------
  // P1 计划重复输出修复：同一轮只输出变化的步骤状态 + 明显轮次分隔线
  // -------------------------------------------------------------------------

  it("同一轮计划状态没变 → 不重复打印（第二次吐同一份计划只补新步骤）", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream('```plan\n{"steps":[{"title":"读入口","status":"doing"},{"title":"写码","status":"pending"}]}\n```');
    vi.advanceTimersByTime(150);
    const firstCount = dev.lines[0].text.match(/⇒ /g)?.length ?? 0;
    expect(firstCount).toBe(2);
    // 同一轮模型把整份计划原样再吐一遍：一个字都不该多打
    dev.appendStream('\n{"version":1,"steps":[{"title":"读入口","status":"doing"},{"title":"写码","status":"pending"}]}\n');
    vi.advanceTimersByTime(150);
    expect(dev.lines[0].text.match(/⇒ /g)?.length ?? 0).toBe(2);
  });

  it("同一轮步骤状态变化 → 只打一行「步骤 N：已完成」，不再全量重打", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream('```plan\n{"steps":[{"title":"读入口","status":"doing"},{"title":"写码","status":"pending"}]}\n```');
    vi.advanceTimersByTime(150);
    // 第二轮同一轮内再吐一份围栏（模型常见的整份重吐，status 已更新）
    dev.appendStream('```plan\n{"steps":[{"title":"读入口","status":"done"},{"title":"写码","status":"doing"}]}\n```');
    vi.advanceTimersByTime(150);
    const text = dev.lines[0].text;
    expect(text).toContain("⇒ 步骤 1：已完成");
    expect(text).toContain("⇒ 步骤 2：进行中");
    // 计划标题只出现过一次，没有被第二轮重复打
    expect(text.match(/⇒ 计划 1：读入口/g)?.length).toBe(1);
    expect(text.match(/⇒ 计划 2：写码/g)?.length).toBe(1);
  });

  it("多轮之间打明显的轮次分隔线，且首轮不打", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream("第一轮正文");
    vi.advanceTimersByTime(150);
    expect(dev.lines.some((l) => l.text.includes("第 2 轮"))).toBe(false);
    // 第二轮开始（上一轮有输出）→ 必须出现分隔线
    dev.beginStreamTurn();
    expect(dev.lines.some((l) => l.text.includes("── 第 2 轮 ──"))).toBe(true);
    dev.appendStream("第二轮正文");
    vi.advanceTimersByTime(150);
    // 分隔线与新一轮正文是两行，不会被粘在同一行里
    const sep = dev.lines.find((l) => l.text.includes("── 第 2 轮 ──"));
    expect(sep?.text.trim()).toBe("── 第 2 轮 ──");
  });
});

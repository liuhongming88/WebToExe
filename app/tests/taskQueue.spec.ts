// @vitest-environment jsdom
// 任务队列：排队 / 取消 / 续跑的状态机单测（纯 store，不依赖 UI）
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useTaskQueueStore } from "../src/stores/taskQueue";

describe("taskQueue · 排队", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("入队后按顺序取出，状态流转 queued → running", () => {
    const q = useTaskQueueStore();
    q.enqueue("任务 A");
    q.enqueue("任务 B");
    expect(q.pending.map((t) => t.prompt)).toEqual(["任务 A", "任务 B"]);

    const first = q.next()!;
    expect(first.prompt).toBe("任务 A");
    expect(first.status).toBe("running");
    expect(q.activeId).toBe(first.id);
    expect(q.pending.map((t) => t.prompt)).toEqual(["任务 B"]);
  });

  it("空文本不入队", () => {
    const q = useTaskQueueStore();
    expect(q.enqueue("   ")).toBeNull();
    expect(q.tasks).toHaveLength(0);
  });

  it("超过上限时丢弃最老的排队任务", () => {
    const q = useTaskQueueStore();
    for (let i = 0; i < 25; i++) q.enqueue(`任务 ${i}`);
    expect(q.pending).toHaveLength(20);
    expect(q.pending[0].prompt).toBe("任务 5");
  });

  it("执行结果回填：成功 / 失败 / 取消", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    q.enqueue("B");
    q.enqueue("C");
    const a = q.next()!;
    q.finish(a.id, { ok: true, summary: "摘要 A" });
    expect(q.tasks[0].status).toBe("done");
    expect(q.tasks[0].summary).toBe("摘要 A");

    const b = q.next()!;
    q.finish(b.id, { ok: false, reason: "编译失败" });
    expect(q.tasks[1].status).toBe("failed");
    expect(q.interruptedId).toBe(b.id);

    const c = q.next()!;
    q.finish(c.id, { ok: false, canceled: true });
    expect(q.tasks[2].status).toBe("canceled");
    expect(q.interruptedId).toBe(c.id);
  });
});

describe("taskQueue · 取消", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("请求取消：shouldStop 立即为真，排队任务全部取消", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    q.enqueue("B");
    q.next();
    q.enqueue("C");
    q.requestCancel();
    expect(q.shouldStop()).toBe(true);
    expect(q.pending).toHaveLength(0);
    expect(q.tasks.filter((t) => t.status === "canceled")).toHaveLength(2);
  });

  it("取出下一个任务时重置取消标记", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    q.requestCancel();
    q.enqueue("B");
    q.next();
    expect(q.shouldStop()).toBe(false);
  });
});

describe("taskQueue · 续跑", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("被取消的任务可生成续跑提示，包含原需求与已完成摘要", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个记账软件");
    const t = q.next()!;
    q.finish(t.id, { ok: false, canceled: true, summary: "已写入 src/main.cpp" });
    const prompt = q.buildResumePrompt()!;
    expect(prompt).toContain("【续跑】");
    expect(prompt).toContain("写一个记账软件");
    expect(prompt).toContain("已写入 src/main.cpp");
    expect(prompt).toContain("不要从头重写");
  });

  it("失败任务同样可续跑", () => {
    const q = useTaskQueueStore();
    q.enqueue("修好编译错误");
    const t = q.next()!;
    q.finish(t.id, { ok: false, reason: "构建失败" });
    expect(q.buildResumePrompt()).toContain("修好编译错误");
  });

  it("成功任务不产生续跑提示", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    const t = q.next()!;
    q.finish(t.id, { ok: true });
    expect(q.buildResumePrompt()).toBeNull();
  });

  it("consumeResume 后不再重复续跑同一任务", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    const t = q.next()!;
    q.finish(t.id, { ok: false, canceled: true });
    expect(q.buildResumePrompt()).toBeTruthy();
    q.consumeResume();
    expect(q.buildResumePrompt()).toBeNull();
  });

  it("clear 清空队列与中断标记", () => {
    const q = useTaskQueueStore();
    q.enqueue("A");
    const t = q.next()!;
    q.finish(t.id, { ok: false, canceled: true });
    q.clear();
    expect(q.tasks).toHaveLength(0);
    expect(q.buildResumePrompt()).toBeNull();
    expect(q.shouldStop()).toBe(false);
  });
});

describe("taskQueue · 持久化与重启恢复", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("任务与失败原因在重启后恢复，待执行任务仍待执行", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个记账软件");
    q.enqueue("写一个贪吃蛇");
    const t = q.next()!;
    q.finish(t.id, {
      ok: false,
      reason: "g++ 报错：main.cpp:12 未定义标识符 Hello",
      summary: "已写入 src/main.cpp",
    });

    // 模拟重启：内存 store 丢弃，留下本地持久化数据
    setActivePinia(createPinia());
    const q2 = useTaskQueueStore();
    expect(q2.tasks).toHaveLength(0); // 不隐式恢复，避免组件测试串味
    q2.restore();

    expect(q2.tasks.map((x) => x.prompt)).toEqual(["写一个记账软件", "写一个贪吃蛇"]);
    expect(q2.tasks[0].status).toBe("failed");
    expect(q2.tasks[0].reason).toContain("main.cpp:12 未定义标识符");
    expect(q2.tasks[0].summary).toBe("已写入 src/main.cpp");
    expect(q2.tasks[1].status).toBe("queued");
  });

  it("重启时运行中的任务转为明确中断，不自动重放写盘或编译", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个计算器");
    q.next();

    setActivePinia(createPinia());
    const q2 = useTaskQueueStore();
    q2.restore();

    expect(q2.tasks[0].status).toBe("canceled");
    expect(q2.tasks[0].reason).toContain("重启");
    expect(q2.activeId).toBe(0);
    expect(q2.pending).toHaveLength(0);
    expect(q2.tasks[0].status).not.toBe("running");
  });

  it("续跑提示带上失败原因，模型才知道上次错在哪", () => {
    const q = useTaskQueueStore();
    q.enqueue("修好编译错误");
    const t = q.next()!;
    q.finish(t.id, { ok: false, reason: "g++ 报错：未定义引用 WinMain" });
    const prompt = q.buildResumePrompt()!;
    expect(prompt).toContain("g++ 报错：未定义引用 WinMain");
  });

  it("失败任务可生成持久化失败上下文，供后续「分析上次失败」注入", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个计算器并编译");
    const t = q.next()!;
    q.finish(t.id, { ok: false, reason: "构建失败：缺少头文件", summary: "已写入 src/main.cpp" });
    const block = q.failureContextBlock()!;
    expect(block).toContain("写一个计算器并编译");
    expect(block).toContain("构建失败：缺少头文件");
    expect(block).toContain("已写入 src/main.cpp");
  });

  it("没有失败任务时不生成失败上下文", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个计算器");
    const t = q.next()!;
    q.finish(t.id, { ok: true, summary: "完成" });
    expect(q.failureContextBlock()).toBeNull();
  });

  it("重启恢复不再自动弹续跑气泡，中断任务留在池里手动恢复", () => {
    const q = useTaskQueueStore();
    q.enqueue("写一个计算器");
    const t = q.next()!;
    q.finish(t.id, { ok: false, canceled: true, reason: "用户取消" });

    setActivePinia(createPinia());
    const q2 = useTaskQueueStore();
    q2.restore();

    expect(q2.interruptedId).toBe(0);
    expect(q2.buildResumePrompt()).toBeNull();
    expect(q2.tasks[0].status).toBe("canceled");
  });
});

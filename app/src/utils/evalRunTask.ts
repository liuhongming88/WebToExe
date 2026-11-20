// 评测执行器的**生产实现**（V8.4.35）
//
// 背景：`evalRunner` 从 V8.3 起只有单测在调，生产侧没有入口 —— 考卷能力等于空转。
// 这里把它接到真实链路：设置页点「跑评测」→ 逐条调开发者模式生成 → 打分 → A/B 比对。
//
// 边界（诚实标注，不伪造证据）：
//   * 只评**生成侧**：是否真产出代码、是否踩「瞎写清单」红线、契约项是否满足；
//   * 本轮**不跑编译/运行**，故 artifacts 不填 compiled/runOk，让 scorer 记 skipped 而不是假通过；
//   * A/B 的唯一变量是 persona/stage（evolved 侧带，baseline 侧不带），不改 prompt。

import { api } from "../api/invoke";
import { buildIntentContract, type ArtifactSnapshot } from "./intentContract";
import type { EvalTask } from "./evalTaskset";
import type { RunEvidence } from "./evalScorer";
import type { Variant } from "../stores/evalRunner";

/** 任务类别 → 生成链路语言 */
const LANG_OF_KIND: Record<string, string> = {
  console: "cpp",
  web: "html",
  game: "html",
  dashboard: "html",
  pdf: "html",
  plugin: "json",
};

export function languageOfTask(task: EvalTask): string {
  return LANG_OF_KIND[task.kind] ?? "html";
}

/** 进化项：evolved 侧统一挂的 persona（与「软件顶级架构大师」身份口径一致） */
const EVOLVED_PERSONA = "软件顶级架构大师";
const EVOLVED_STAGE = "final";

/**
 * 造一个真实的 runTask：调 `dev_generate_code`（开发者模式直连 API），
 * 拿回代码文本作为产物证据。抛错由 runSuite 兜住并记 null 分。
 */
export function makeDevRunTask(): (task: EvalTask, variant: Variant) => Promise<RunEvidence> {
  return async (task, variant) => {
    const language = languageOfTask(task);
    const res = await api.generateDevCode(
      task.prompt,
      language,
      variant === "evolved" ? EVOLVED_STAGE : undefined,
      undefined,
      variant === "evolved" ? EVOLVED_PERSONA : undefined,
    );

    const body = (res?.code || res?.text || "").trim();
    const files: ArtifactSnapshot["files"] = body
      ? [{ path: `${language}://generated`, size: body.length, content: body }]
      : [];

    // 契约口径与 evalRunner 内部默认一致（同一卷必须同一口径）
    const contract = buildIntentContract(task.prompt, {
      language: task.kind === "console" ? "cpp" : task.kind === "web" ? "html" : "",
      uiType: task.kind === "console" ? "console" : task.kind === "web" ? "web" : "",
    });

    return {
      userNeed: task.prompt,
      contract,
      artifacts: {
        files,
        // compiled / runOk 留空 = 本轮没跑编译，交给 scorer 记 skipped（绝不写成 true 骗分）
        lastError: res?.ok ? undefined : res?.note || "生成失败：无代码产出",
      },
      steps: 1,
    };
  };
}

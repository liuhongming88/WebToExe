// L7 · 领域泛化（前端侧）
//
// 代码生成只是交付物的一种。网文 / 视频脚本 / 文档写作需要各自的子目标模板与验收口径，
// 否则会出现「写 3000 字」被当成「没有量化验收」。
//
// 本文件提供：
//   1. 与 Rust `kernel::domain` 同口径的本地识别（Tauri 未就绪时兜底）；
//   2. 静态模板（后端不可用时 Plan v1 也有档位）；
//   3. 从后端拉取权威模板（可用时覆盖静态值）。

import { api } from "../api/invoke";
import type { DomainInfoDTO } from "../api/modules/runState";

export type DomainTag = "code" | "novel" | "video" | "doc";

export interface DomainProfileView {
  tag: DomainTag;
  displayName: string;
  subgoalTemplates: string[];
  acceptanceHints: string[];
  requiresObjectiveEvidence: boolean;
  confidenceCeiling: number;
}

/** 静态兜底：与 Rust 端注册表保持一致 */
export const DOMAIN_PROFILES: Record<DomainTag, DomainProfileView> = {
  code: {
    tag: "code",
    displayName: "代码 / 可执行程序",
    subgoalTemplates: ["确认需求与运行环境", "落盘源码", "编译通过", "运行探针通过"],
    acceptanceHints: ["编译成功（exit=0）", "产物可启动", "关键路径有测试或探针"],
    requiresObjectiveEvidence: true,
    confidenceCeiling: 100,
  },
  novel: {
    tag: "novel",
    displayName: "网文 / 小说",
    subgoalTemplates: ["确定题材与主线", "拆章节大纲", "逐章成稿", "字数与连续性自检"],
    acceptanceHints: ["总字数 / 每章字数", "章节数与顺序", "主线冲突与人物弧光可复述"],
    requiresObjectiveEvidence: false,
    confidenceCeiling: 85,
  },
  video: {
    tag: "video",
    displayName: "视频脚本 / 分镜",
    subgoalTemplates: ["确定受众与时长", "写口播/分镜脚本", "核对镜头与字幕", "节奏与合规自检"],
    acceptanceHints: ["总时长（秒）", "镜头数 / 分镜表", "口播字数与字幕完整"],
    requiresObjectiveEvidence: false,
    confidenceCeiling: 85,
  },
  doc: {
    tag: "doc",
    displayName: "文档 / 报告",
    subgoalTemplates: ["明确读者与结论", "搭结构大纲", "成稿", "事实与引用核对"],
    acceptanceHints: ["页数 / 字数", "章节结构完整", "每个结论有来源或数据"],
    requiresObjectiveEvidence: false,
    confidenceCeiling: 85,
  },
};

/**
 * 本地领域识别（顺序：novel → video → doc → code）。
 * 与 Rust `detect_domain` 同口径，确保前后端不会给出两个结论。
 */
export function detectDomain(text: string): DomainTag {
  const t = text.toLowerCase();
  if (["小说", "网文", "章节", "主角", "剧情", "连载", "番茄小说"].some((k) => t.includes(k))) {
    return "novel";
  }
  // 「脚本」是宽词：既是「视频脚本」也是「Python/ shell 脚本」。单字触发会把代码任务
  // 误判成 video（用 Python 写个脚本批量改名 → 验收按「时长/镜头数」，代码域被错套视频模板）。
  // 仅当命中强视频词（视频/分镜/口播/短视频/抖音/剪辑/字幕）才判 video；「脚本」需搭配视频上下文。
  if (["视频", "分镜", "口播", "剪辑", "短视频", "抖音", "字幕"].some((k) => t.includes(k))) {
    return "video";
  }
  if (t.includes("脚本") && /视频|短片|口播|抖音|分镜|片头|片尾|vlog|短视频/i.test(t)) {
    return "video";
  }
  if (["文档", "报告", "白皮书", "方案", "总结", "论文", "说明书", "prd"].some((k) => t.includes(k))) {
    return "doc";
  }
  return "code";
}

export function domainProfile(tag: string): DomainProfileView {
  return DOMAIN_PROFILES[(tag as DomainTag) in DOMAIN_PROFILES ? (tag as DomainTag) : "code"];
}

/**
 * 非代码领域的计划种子：领域模板 + 需求里的量化验收（最多 6 条）。
 * 代码领域返回空数组，保持原有 Plan v1 行为不变。
 */
export function domainPlanSeed(tag: string, acceptance: string[]): string[] {
  const p = domainProfile(tag);
  if (p.tag === "code") return [];
  // 需求分析器给的验收多半是代码口径（编译/生成源码），非代码领域要剔除，避免误导
  const codeOnly = /编译|生成代码|源码|exe|构建通过|运行探针/i;
  const fromReq = acceptance
    .filter((a) => !codeOnly.test(a))
    .slice(0, 2)
    .map((a) => `验收：${a}`);
  return [...p.subgoalTemplates, ...fromReq];
}

let remoteProfiles: DomainProfileView[] | null = null;

/** 拉取后端权威模板（失败回落静态值，绝不阻断主流程） */
export async function loadDomainProfiles(): Promise<DomainProfileView[]> {
  if (remoteProfiles) return remoteProfiles;
  if (typeof api.runStateDomainProfiles !== "function") return Object.values(DOMAIN_PROFILES);
  const list = await api.runStateDomainProfiles().catch(() => null);
  if (list && list.length) {
    remoteProfiles = list.map((d: DomainInfoDTO) => ({
      tag: d.tag as DomainTag,
      displayName: d.displayName,
      subgoalTemplates: d.subgoalTemplates,
      acceptanceHints: d.acceptanceHints,
      requiresObjectiveEvidence: d.requiresObjectiveEvidence,
      confidenceCeiling: d.confidenceCeiling,
    }));
    return remoteProfiles;
  }
  return Object.values(DOMAIN_PROFILES);
}

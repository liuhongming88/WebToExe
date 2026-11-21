/**
 * ponytail 反冗余约束（极简工程准则）
 *
 * 落地两件事：
 *   ① 提示词层：ANTI_REDUNDANCY_RULES 拼进所有「代码生成角色」的系统提示词（开发者模式主提示、
 *      专家中心各专家人设），让模型在动笔前先想「能不能复用/能不能少写」。
 *   ② 门禁层：auditRedundancy() 对「本次新增文件数 / 单文件行数 / 新增总行数」做异常预警，
 *      供写盘后与编译前调用（只预警不静默阻断，block 级才需要用户确认继续）。
 *
 * 设计原则：纯函数、无副作用、无依赖，方便在任何链路里调用与单测。
 */

export const ANTI_REDUNDANCY_RULES = [
  "【反冗余约束 · 必读（ponytail 极简工程准则）】",
  "1. 极简实现：能用现有代码解决的绝不新建文件；能改三行解决的绝不重写整个文件。",
  "2. 优先复用：动手前先 read_file / grep / list_dir 确认项目里是否已有同类函数、组件、工具，命中就复用或改造，禁止平行再造一份。",
  "3. 不造无用轮子：不引入框架或第三方库来解决标准库/平台已有能力就能解决的问题；不写「将来可能会用」的空壳函数、无调用者的工具类、只做转发的封装层。",
  "4. 一文件一职责：新文件必须是「现有文件放不下」才新增，新增前要能说清它替谁解决了什么、为什么不能放进已有文件。",
  "5. 删除优于新增：同一功能出现两套实现时，先合并并删除旧的，而不是再叠一层新的。",
  "6. 代码卫生：注释只写在真正难懂处（算法/坑点），禁止逐行复述式注释、禁止残留注释掉的旧实现与死代码。",
  "7. 自检话术：交付前用一句话说明「复用了什么 / 新增了什么 / 为什么必须新增」，说不清就别新增。",
].join("\n");

/** 门禁阈值：超过即预警（block 级阈值 = 2 倍） */
export const REDUNDANCY_LIMITS = {
  /** 一次任务新增文件数的合理上限 */
  maxNewFiles: 3,
  /** 单文件合理的行数上限（超出应先考虑拆分或复用） */
  maxFileLines: 400,
  /** 一次任务新增代码总行数上限 */
  maxTotalNewLines: 600,
} as const;

export interface RedundancyInput {
  /** 本次任务新增的文件数 */
  newFiles: number;
  /** 本次任务改动（含新增）的文件数 */
  changedFiles?: number;
  /** 本次任务新增的代码总行数 */
  totalNewLines: number;
  /** 行数最多的文件名 */
  biggestFileName?: string;
  /** 行数最多文件的行数 */
  biggestFileLines?: number;
}

export interface RedundancyVerdict {
  level: "ok" | "warn" | "block";
  reasons: string[];
  /** 给模型/用户看的一句话处理建议 */
  advice: string;
}

/**
 * 反冗余门禁：判断本次改动是否触碰到「堆文件 / 堆代码」红线。
 * - block：新增文件数或总行数超过上限两倍 —— 要求先合并复用再继续；
 * - warn：越过单条阈值 —— 提示确认是否必要，允许继续；
 * - ok：无异常。
 */
export function auditRedundancy(input: RedundancyInput): RedundancyVerdict {
  const { maxNewFiles, maxFileLines, maxTotalNewLines } = REDUNDANCY_LIMITS;
  const newFiles = Math.max(0, Number(input.newFiles) || 0);
  const totalNewLines = Math.max(0, Number(input.totalNewLines) || 0);
  const biggest = Math.max(0, Number(input.biggestFileLines) || 0);

  const reasons: string[] = [];
  let level: RedundancyVerdict["level"] = "ok";

  if (newFiles > maxNewFiles * 2) {
    level = "block";
    reasons.push(`本次新增 ${newFiles} 个文件，超过上限 ${maxNewFiles} 的两倍：疑似平行造轮子`);
  } else if (newFiles > maxNewFiles) {
    level = "warn";
    reasons.push(`本次新增 ${newFiles} 个文件，超过建议上限 ${maxNewFiles}`);
  }

  if (totalNewLines > maxTotalNewLines * 2) {
    level = "block";
    reasons.push(`本次新增 ${totalNewLines} 行代码，超过上限 ${maxTotalNewLines} 的两倍：疑似堆代码而非复用`);
  } else if (totalNewLines > maxTotalNewLines) {
    level = "warn";
    reasons.push(`本次新增 ${totalNewLines} 行代码，超过建议上限 ${maxTotalNewLines}`);
  }

  if (biggest > maxFileLines * 2) {
    level = "block";
    reasons.push(`单个文件 ${input.biggestFileName || ""} 已达 ${biggest} 行，超过 ${maxFileLines} 的两倍：应先拆分或抽出复用`);
  } else if (biggest > maxFileLines) {
    if (level === "ok") level = "warn";
    reasons.push(`单个文件 ${input.biggestFileName || ""} 已达 ${biggest} 行，超过建议上限 ${maxFileLines}`);
  }

  return {
    level,
    reasons,
    advice:
      level === "ok"
        ? "反冗余检查通过。"
        : level === "warn"
          ? "反冗余预警：请确认这些新增是否真的必要；能复用/合并就先复用/合并，再继续。"
          : "反冗余拦截：新增规模已明显超出合理范围，请先复用现有实现或合并文件，减到阈值以内再继续。",
  };
}

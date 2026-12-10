// evolve 域 IPC（L7 自举进化隔离舱）：由 invoke.ts 聚合为统一的 api 对象。
import { invoke } from "@tauri-apps/api/core";
import type {
  BootstrapSourceFile,
  EvolveAutoReport,
  EvolveCompileOutcome,
  EvolveLastAuto,
  EvolvePreflight,
  EvolveResult,
  EvolveSession,
  RustApplyPatchResult,
} from "../types";

export const evolveApi = {
  /** 读当前进化会话（无会话返回 null，不报错；读前后端会自愈幽灵会话） */
  evolveStatus: () => invoke<EvolveSession | null>("evolve_status"),
  /** 自进化预检：源码根 / git / cargo / node / 待处理会话，一次问清能不能跑 */
  evolvePreflight: () => invoke<EvolvePreflight>("evolve_preflight"),
  /** 读自动回路最近一次收尾报告（无记录返回 null） */
  evolveLastAuto: () => invoke<EvolveLastAuto | null>("evolve_last_auto"),
  /** 开启一次自进化：git clone 活仓库到影子沙箱，进入 mutating 状态 */
  evolveStart: (brief: string) => invoke<EvolveSession>("evolve_start", { brief }),
  /**
   * 全自动进化回路：感知→动作→观察→自纠错。
   * 没有可用会话时按 brief 新开沙箱；autoFinish=true 时编译通过后自动跑测试 + 出补丁包。
   */
  evolveAutoRun: (brief: string | null, maxSteps = 16, autoFinish = true) =>
    invoke<EvolveAutoReport>("evolve_auto_run", { brief, maxSteps, autoFinish }),
  /** 沙箱内外科手术补丁（SEARCH/REPLACE 文本），路径相对 git 仓库根 */
  evolveApplyPatch: (path: string, patchText: string) =>
    invoke<RustApplyPatchResult>("evolve_apply_patch", { path, patchText }),
  /** 读影子沙箱内文件（相对 git 仓库根的路径列表，单文件上限 256KB） */
  evolveReadFile: (paths: string[]) =>
    invoke<BootstrapSourceFile[]>("evolve_read_file", { paths }),
  /** 沙箱内 cargo check --release --offline */
  evolveCompileCheck: () => invoke<EvolveCompileOutcome>("evolve_compile_check"),
  /** 沙箱内 cargo test --lib --release --offline（全绿门禁） */
  evolveCompileTest: () => invoke<EvolveCompileOutcome>("evolve_compile_test"),
  /** 沙箱内 npm run build（前端类型检查 + vite 产物） */
  evolveFrontendBuild: () => invoke<EvolveCompileOutcome>("evolve_frontend_build"),
  /** 组装 patch.zip：前端构建 → cargo build → 签名 → 进入 awaiting_approval */
  evolveBuildPatch: () => invoke<EvolveSession>("evolve_build_patch"),
  /** 人类【立即重启】授权：验签→解包→写交易文件→拉起启动器→退出主程序 */
  evolveApproveApply: () => invoke<void>("evolve_approve_apply"),
  /** 放弃本次进化：标记 rejected 并清理影子沙箱 */
  evolveReject: () => invoke<void>("evolve_reject"),
  /** 读最近一次进化结果（启动器写回的 *.result.json） */
  evolveResult: () => invoke<EvolveResult | null>("evolve_result"),
};

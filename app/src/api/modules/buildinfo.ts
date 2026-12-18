// 构建指纹（V9.3.2）：让「数据大屏」能自证包内容（提交、编译参数、签名 keyid）。
// 场景：多会话并行 + 本机内存不足降配出包时，不再靠人工比对时间戳推断包内容。
// 注意：不要放进 modules/build.ts —— 那是「构建/导出」业务 API，语义不同。
import { invoke } from "@tauri-apps/api/core";

/** 构建指纹（与 Rust `BuildInfo` 的 camelCase 序列化对齐） */
export interface BuildInfo {
  /** 应用版本（Cargo.toml） */
  version: string;
  /** 构建时的提交短 SHA */
  sha: string;
  /** clean / dirty / unknown */
  dirty: string;
  /** debug / release */
  profile: string;
  /** 实际生效的 codegen-units（manifest = 用仓库配置） */
  codegenUnits: string;
  /** 实际生效的并行编译任务数 */
  jobs: string;
  /** rustc 版本串 */
  rustc: string;
  /** 构建时间（unix 秒） */
  builtAt: number;
  /** 发布签名公钥 keyid */
  keyId: string;
}

export const buildInfoApi = {
  /** 读取当前二进制的构建指纹 */
  buildInfoGet: () => invoke<BuildInfo>("build_info_get"),
};

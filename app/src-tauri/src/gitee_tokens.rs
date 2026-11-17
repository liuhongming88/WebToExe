//! Gitee 相关的常量与 tokens —— **统一维护一处，多处引用**。
//!
//! 架构原则：
//! - token 最小权限化（仓库级 / contents write only），可随时吊销轮换；
//! - 所有硬编码 token 集中在此，轮换时只改一行；
//! - 业务模块通过 `use crate::gitee_tokens::*` 或显式 use 引入，
//!   禁止在各 .rs 里自行拼常量字符串（避免多处不同步）。

// ---------------------------------------------------------------------------
// Bot Token（Gitee 仓库级私人令牌）
// ---------------------------------------------------------------------------

/// 联邦自进化上报 bot token。
/// 仓库：liuhongming88/WebToExeLhm-reports（仅 contents 写权限）。
/// 所有用户装完软件自动生效，无需配置。
pub const BOT_REPORT_TOKEN: &str = "b849afe6b3eb6a6d46f1a1db89fc4149";

/// MinGW Gitee 镜像下载 token（同一 bot token，私有 Release 附件需要 Bearer 鉴权）。
/// 仓库：WebToExe/min-gw（仅 contents 读权限）。
pub const BOT_MIRROR_TOKEN: &str = "b849afe6b3eb6a6d46f1a1db89fc4149";

// ---------------------------------------------------------------------------
// 默认仓库配置（供 reports.rs default_*() 使用）
// ---------------------------------------------------------------------------

pub const DEFAULT_OWNER: &str = "liuhongming88";
pub const DEFAULT_REPO_REPORT: &str = "WebToExeLhm-reports";
pub const DEFAULT_GITEE_ENDPOINT: &str = "https://gitee.com";
pub const DEFAULT_BRANCH: &str = "master";

// ---------------------------------------------------------------------------
// MinGW 镜像地址（供 manager.rs mirror_tests + download 链路使用）
// ---------------------------------------------------------------------------

/// Gitee 极速镜像（国内首选，匿名 + Bearer 双通）。
pub const MINGW_GITEE_MIRROR: &str =
    "https://gitee.com/WebToExe/min-gw/releases/download/v13.2.0/mingw64-13.2.0.7z";

/// GitHub 官方源（第一降级，速度慢但稳定）。
pub const MINGW_GITHUB_OFFICIAL: &str =
    "https://github.com/niXman/mingw-builds-binaries/releases/download/13.2.0-rt_v11-rev1/x86_64-13.2.0-release-posix-seh-ucrt-rt_v11-rev1.7z";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_not_empty() {
        assert!(!BOT_REPORT_TOKEN.is_empty(), "report token 不能为空");
        assert!(!BOT_MIRROR_TOKEN.is_empty(), "mirror token 不能为空");
    }

    #[test]
    fn defaults_point_to_gitee() {
        assert!(DEFAULT_GITEE_ENDPOINT.starts_with("https://gitee.com"));
        assert!(MINGW_GITEE_MIRROR.contains("gitee.com/WebToExe/min-gw"));
        assert!(MINGW_GITHUB_OFFICIAL.contains("github.com/niXman"));
    }
}

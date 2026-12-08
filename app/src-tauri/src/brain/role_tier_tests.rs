    use super::tier_for_role;

    /// P0 角色档位：chat / research 走 fast，其余角色不动档位（保持 auto）。
    #[test]
    fn tier_mapping_is_conservative() {
        assert_eq!(tier_for_role("chat"), Some("fast"));
        assert_eq!(tier_for_role("research"), Some("fast"));
        assert_eq!(tier_for_role(" RESEARCH "), Some("fast"));
        // 编码 / 架构 / 界面 / 桌面操作：要质量，绝不被降档
        assert_eq!(tier_for_role("code"), None);
        assert_eq!(tier_for_role("ui"), None);
        assert_eq!(tier_for_role("architect"), None);
        assert_eq!(tier_for_role("os"), None);
        assert_eq!(tier_for_role(""), None);
    }

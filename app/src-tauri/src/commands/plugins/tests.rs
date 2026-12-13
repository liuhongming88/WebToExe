    use super::*;
    use std::io::Write;

    /// 网关身份校验：必须只认本平台网关，别把第三方免费池网关当成自家网关。
    /// 两条样本均来自 2026-11-20 真实抓包（8788=平台网关，8787=DSH free-gateway 插件）。
    #[test]
    fn gateway_identity_rejects_foreign_free_pool() {
        let platform = r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","host":"127.0.0.1","port":8788,"version":"8.4.34-rust","auth":"dynamic-token|external-key","externalKey":false,"sources":3}"#;
        assert!(
            is_platform_gateway_health(platform),
            "平台网关（带 auth/version-rust）必须被认出"
        );

        let foreign = r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","owner":"plugin","port":8787,"host":"127.0.0.1","pid":4324,"version":"1.2.1","startedAt":"2026-11-20T13:02:18.109Z","settings":{"plan":false}}"#;
        assert!(
            !is_platform_gateway_health(foreign),
            "第三方 free-gateway（结构相近但无 auth、version 非 -rust）必须被拒，否则会拿本进程 token 打它 → 401"
        );

        // 兜底：空体 / 非 JSON / 普通 2xx 页面都不算平台网关
        assert!(!is_platform_gateway_health(""));
        assert!(!is_platform_gateway_health("<html>ok</html>"));
        assert!(!is_platform_gateway_health("{\"ok\":true}"));
    }

    /// 仅靠 version 后缀也能认出（auth 字段万一被未来版本改名时的兜底口径）。
    #[test]
    fn gateway_identity_accepts_version_suffix_alone() {
        assert!(is_platform_gateway_health(r#"{"version":"9.0.0-rust"}"#));
        assert!(!is_platform_gateway_health(r#"{"version":"1.2.1"}"#));
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("webtoexe-plugin-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// node 子进程在并行测试里同时拉起多个时，本机会偶发「exit≠0 且 stderr 为空」的静默失败
    /// （实测：gui_index_mjs_is_valid_js 单独跑必绿，全量并行跑偶红）。
    /// 统一用 crate 级 node 锁（与 abort 用例的 node.exe 强杀互斥），串成串。
    fn node_guard() -> std::sync::MutexGuard<'static, ()> {
        crate::test_guard::node()
    }

    /// 写一个假 plugin.json 到 dir。
    fn write_plugin_json(
        dir: &Path,
        id: &str,
        name: &str,
        version: &str,
        ptype: &str,
        enabled: bool,
    ) {
        std::fs::create_dir_all(dir).unwrap();
        let json = serde_json::json!({
            "id": id,
            "name": name,
            "version": version,
            "type": ptype,
            "enabled": enabled,
        });
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&json).unwrap(),
        )
        .unwrap();
    }

    /// 用 zip crate 生成一个测试 zip（entries: 文件名 → 内容）。
    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = std::fs::File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }

    #[test]
    fn signed_zip_requires_valid_minisign_and_marks_verified() {
        let kp = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let base = tmp_dir("signed-install");
        let zip = base.join("signed.zip");
        make_zip(
            &zip,
            &[("plugin.json", br#"{"id":"signed","name":"Signed plugin"}"#)],
        );
        let bytes = std::fs::read(&zip).unwrap();
        let sig = minisign::sign(
            Some(&kp.pk),
            &kp.sk,
            std::io::Cursor::new(&bytes),
            None,
            None,
        )
        .unwrap();

        let info = install_signed_zip_to_with_key(&base, &zip, &sig.to_string(), &kp.pk)
            .expect("有效 minisign 签名应允许安装");
        assert_eq!(info.signature_status, "verified");

        let other = tmp_dir("signed-install-tampered");
        let tampered_zip = other.join("tampered.zip");
        let mut tampered = bytes.clone();
        tampered[0] ^= 0x01;
        std::fs::write(&tampered_zip, tampered).unwrap();
        let err = install_signed_zip_to_with_key(&other, &tampered_zip, &sig.to_string(), &kp.pk)
            .expect_err("ZIP 任一字节变化都必须验签失败");
        assert_eq!(err.code, "PLUGIN_SIGNATURE_INVALID");
        assert!(!other.join("signed").exists(), "验签失败不得落插件目录");

        std::fs::remove_dir_all(&base).ok();
        std::fs::remove_dir_all(&other).ok();
    }

    #[test]
    fn install_rejects_unknown_permission_fields() {
        let base = tmp_dir("permission-typo");
        let zip = base.join("bad.zip");
        make_zip(
            &zip,
            &[(
                "plugin.json",
                br#"{"id":"bad-perm","name":"Bad","permissions":{"spawnAll":true}}"#,
            )],
        );
        let err = install_zip_to(&base, &zip).expect_err("拼错的权限字段不得静默忽略");
        assert_eq!(err.code, "PLUGIN_JSON");
        assert!(!base.join("bad-perm").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn install_rejects_unsafe_listen_permissions() {
        for (tag, listen) in [
            ("public-host", serde_json::json!({"host":"0.0.0.0","port":8080})),
            ("zero-port", serde_json::json!({"port":0})),
            ("privileged", serde_json::json!({"port":80})),
            ("bad-range", serde_json::json!({"port":[9000,8000]})),
        ] {
            let base = tmp_dir(tag);
            let zip = base.join("bad.zip");
            let manifest = serde_json::json!({
                "id": "bad-listen",
                "name": "Bad listen",
                "permissions": {"listen": listen}
            });
            let raw = serde_json::to_string(&manifest).unwrap();
            make_zip(&zip, &[("plugin.json", raw.as_bytes())]);
            let err = install_zip_to(&base, &zip)
                .expect_err("非回环地址、0/特权端口和倒置范围都必须拒绝");
            assert_eq!(err.code, "PLUGIN_PERMISSION_DENIED", "case={tag}");
            assert!(!base.join("bad-listen").exists(), "case={tag}");
            std::fs::remove_dir_all(&base).ok();
        }
    }

    // ---- 1. get_plugins：正确解析假 plugin.json ----
    #[test]
    fn get_plugins_parses_plugin_json() {
        let base = tmp_dir("scan");
        write_plugin_json(&base.join("demo"), "demo", "演示插件", "1.2.3", "rpa", true);
        write_plugin_json(
            &base.join("net"),
            "net-plugin",
            "网络助手",
            "0.9.0",
            "web",
            false,
        );
        // 无 plugin.json 的目录应被跳过
        std::fs::create_dir_all(base.join("junk")).unwrap();

        let list = scan_plugins(&base);
        assert_eq!(list.len(), 2, "应解析出 2 个插件：{list:?}");
        let demo = list.iter().find(|p| p.id == "demo").expect("应有 demo");
        assert_eq!(demo.name, "演示插件");
        assert_eq!(demo.version, "1.2.3");
        assert_eq!(demo.plugin_type, "rpa");
        assert!(demo.enabled);
        assert_eq!(demo.dir.as_deref(), Some("demo"));
        let net = list
            .iter()
            .find(|p| p.id == "net-plugin")
            .expect("应有 net-plugin");
        assert!(!net.enabled, "net-plugin 应处于禁用状态");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 1b. get_plugins：plugins/ 不存在 → 空列表（不报错） ----
    #[test]
    fn get_plugins_missing_dir_returns_empty() {
        let base = tmp_dir("nofolder");
        let list = scan_plugins(&base.join("nonexistent"));
        assert!(list.is_empty());
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2. install_plugin_zip：正常安装 ----
    #[test]
    fn install_zip_installs_valid_plugin() {
        let base = tmp_dir("install-ok");
        let manifest = serde_json::json!({
            "id": "hello",
            "name": "Hello 插件",
            "version": "1.0.0",
            "type": "rpa",
            "enabled": true,
        });
        let zip = base.join("hello.zip");
        make_zip(
            &zip,
            &[
                (
                    "hello/plugin.json",
                    serde_json::to_string_pretty(&manifest).unwrap().as_bytes(),
                ),
                ("hello/main.js", b"console.log('hi');"),
            ],
        );

        let info = install_zip_to(&base, &zip).expect("安装应成功");
        assert_eq!(info.id, "hello");
        assert_eq!(info.name, "Hello 插件");
        assert_eq!(info.version, "1.0.0");
        assert!(info.enabled);
        // 文件已落盘
        assert!(base.join("hello/plugin.json").is_file());
        assert!(base.join("hello/main.js").is_file());
        // staging 已清理，无残留
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "不应残留 staging 目录");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2a. install_plugin_zip：拒绝含 ../ 的恶意 zip（Zip Slip）----
    #[test]
    fn install_zip_rejects_path_traversal() {
        let base = tmp_dir("install-evil");
        let zip = base.join("evil.zip");
        // 恶意 entry：路径穿越 ../，企图逃出 plugins/
        make_zip(
            &zip,
            &[
                ("plugin.json", br#"{"id":"evil","name":"evil"}"#),
                ("../evil.txt", b"pwned"),
            ],
        );

        let err = install_zip_to(&base, &zip).expect_err("必须拒绝 ../ 路径穿越");
        assert_eq!(
            err.code, "PLUGIN_UNSAFE",
            "应报 PLUGIN_UNSAFE：{}",
            err.message
        );
        // 越界文件绝不能写出 plugins/ 之外
        let parent = base.parent().unwrap();
        assert!(
            !parent.join("evil.txt").exists(),
            "恶意文件不得写出插件目录之外"
        );
        // staging 已清理
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "失败后不应残留 staging");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 2b. install_plugin_zip：缺 plugin.json → 清理并报错 ----
    #[test]
    fn install_zip_without_manifest_cleans_up() {
        let base = tmp_dir("install-nomanifest");
        let zip = base.join("no-mf.zip");
        make_zip(&zip, &[("src/main.js", b"console.log(1);")]);

        let err = install_zip_to(&base, &zip).expect_err("缺少 plugin.json 应报错");
        assert_eq!(err.code, "PLUGIN_INVALID");
        // 解压出的文件必须被清理，plugins/ 下无残留
        let leftovers = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| !e.file_name().to_string_lossy().ends_with(".zip"))
            .count();
        assert_eq!(leftovers, 0, "失败后应清理所有解压文件：{leftovers:?}");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 3. toggle_plugin：改 enabled 写回，保留其他字段 ----
    #[test]
    fn toggle_plugin_updates_enabled_and_preserves_fields() {
        let base = tmp_dir("toggle");
        write_plugin_json(&base.join("demo"), "demo", "演示", "1.0.0", "rpa", true);

        let updated = toggle_plugin_in(&base, "demo", false).expect("切换应成功");
        assert!(!updated.enabled, "enabled 应为 false");
        // 写回后其他字段保留
        let raw = std::fs::read_to_string(base.join("demo/plugin.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["name"], "演示");
        assert_eq!(v["version"], "1.0.0");
        assert_eq!(v["type"], "rpa");
        assert_eq!(v["enabled"], false);
        // 再切回 true
        let updated2 = toggle_plugin_in(&base, "demo", true).expect("切回应成功");
        assert!(updated2.enabled);
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 3a. toggle_plugin：不存在的插件报错 ----
    #[test]
    fn toggle_plugin_missing_id_errors() {
        let base = tmp_dir("toggle-miss");
        let err = toggle_plugin_in(&base, "ghost", true).expect_err("不存在应报错");
        assert_eq!(err.code, "PLUGIN_NOT_FOUND");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- id 白名单 ----
    #[test]
    fn plugin_id_whitelist() {
        assert!(valid_plugin_id("demo"));
        assert!(valid_plugin_id("net-plugin"));
        assert!(valid_plugin_id("a_b-1"));
        assert!(!valid_plugin_id(""));
        assert!(!valid_plugin_id("../evil"));
        assert!(!valid_plugin_id("a b"));
        assert!(!valid_plugin_id("中文id"));
        assert!(!valid_plugin_id(&"x".repeat(65)));
    }

    // ---- 内置插件种子（provider-web-rpa）----
    #[test]
    fn builtin_provider_web_rpa_seeded() {
        let base = tmp_dir("builtin-seed");
        seed_builtin_to(&base);
        // 1) 种子成功：find_plugin_dir 能定位
        let dir = find_plugin_dir(&base, "provider-web-rpa").expect("内置插件应被种子");
        // 2) manifest 解析正确：provider 类型 + builtin runtime + 方法声明
        let info = parse_plugin_info(&dir).expect("manifest 应可解析");
        assert_eq!(info.id, "provider-web-rpa");
        assert_eq!(info.plugin_type, "provider");
        assert_eq!(info.runtime, "builtin");
        assert!(info.methods.contains(&"chatStream".to_string()));
        assert!(info.methods.contains(&"listModels".to_string()));
        assert_eq!(info.status, "installed");
        // 3) 安装回执存在
        assert!(dir.join(".contract.json").is_file());
        // 4) 幂等：再次种子不覆盖（保留原状态）
        let before = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        seed_builtin_to(&base);
        let after = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        assert_eq!(before, after, "二次种子应跳过（幂等）");
        // 5) 扫描列表包含内置插件
        let list = scan_plugins(&base);
        assert!(list.iter().any(|p| p.id == "provider-web-rpa"));
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 内置插件种子（全部 4 个：provider-web-rpa / provider-ollama / linter-win32 / skill-gourmet-ui）----
    #[test]
    fn builtin_plugins_all_seeded() {
        let base = tmp_dir("builtin-all");
        seed_builtin_to(&base);

        // 每个内置插件都须被种子到目录
        for bp in BUILTIN_PLUGINS {
            let dir = find_plugin_dir(&base, bp.id)
                .unwrap_or_else(|| panic!("内置插件应被种子：{}", bp.id));
            let info =
                parse_plugin_info(&dir).unwrap_or_else(|| panic!("{} manifest 应可解析", bp.id));
            assert_eq!(info.id, bp.id);
            // 入口文件已落盘（按 entry_name）
            assert!(
                dir.join(bp.entry_name).is_file(),
                "{} 入口文件 {} 应落盘",
                bp.id,
                bp.entry_name
            );
            // 安装回执存在
            assert!(dir.join(".contract.json").is_file());
            // 内置插件的 enabled 必须与 manifest 声明一致（不用例外列表——例外列表会随
            // 默认禁用插件增多而失去不变式约束力；manifest 写错或代码硬改 enabled 都会被抓住）
            let declared: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
            let declared_enabled = declared
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true); // manifest 缺省 enabled 视为 true
            assert_eq!(
                info.enabled, declared_enabled,
                "{} 的 enabled 应与 manifest 声明一致",
                bp.id
            );
        }

        // 各类型覆盖断言
        let list = scan_plugins(&base);
        assert_eq!(list.len(), BUILTIN_PLUGINS.len(), "应种子全部内置插件");
        assert!(list.iter().any(|p| p.plugin_type == "provider"));
        assert!(list.iter().any(|p| p.plugin_type == "linter"));
        assert!(list.iter().any(|p| p.plugin_type == "skill"));
        // toolchain 类型：新增示例插件（默认禁用）
        assert!(list.iter().any(|p| p.plugin_type == "toolchain"));

        // skill 类型：runtime=none + entry=prompt.md（纯配置包，无入口进程）
        let skill = find_plugin_dir(&base, "skill-gourmet-ui").unwrap();
        let skill_info = parse_plugin_info(&skill).unwrap();
        assert_eq!(skill_info.runtime, "none");
        assert_eq!(skill_info.entry, "prompt.md");

        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 内置插件种子：provider-stress-test（熔断验证专用）----
    #[test]
    fn builtin_provider_stress_test_seeded() {
        let base = tmp_dir("builtin-stress");
        seed_builtin_to(&base);
        let dir = find_plugin_dir(&base, "provider-stress-test").expect("压力测试插件应被种子");
        let info = parse_plugin_info(&dir).expect("manifest 应可解析");
        assert_eq!(info.plugin_type, "provider");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.entry, "index.mjs");
        assert!(info.methods.contains(&"listModels".to_string()));
        assert!(info.methods.contains(&"chatStream".to_string()));
        assert!(dir.join("index.mjs").is_file(), "入口应落盘");
        assert!(dir.join(".contract.json").is_file(), "安装回执应存在");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：内置版本 > 本地版本 → 强制覆盖 ----
    #[test]
    fn builtin_refresh_on_version_bump() {
        let base = tmp_dir("builtin-bump");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "provider-ollama")
            .unwrap();
        let dir = base.join("provider-ollama");
        std::fs::create_dir_all(&dir).unwrap();
        // 预置旧版本（0.0.1 必低于内置 1.0.0）+ 正常入口
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v["version"] = serde_json::json!("0.0.1");
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        let builtin_ver = manifest_version(bp.manifest).unwrap();
        assert_eq!(info.version, builtin_ver, "应刷新为内置版本");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：同版本但清单内容变化（如 linter CSS→C++）→ 强制覆盖 ----
    #[test]
    fn builtin_refresh_on_content_drift() {
        let base = tmp_dir("builtin-drift");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "linter-win32")
            .unwrap();
        let dir = base.join("linter-win32");
        std::fs::create_dir_all(&dir).unwrap();
        // 同版本（1.0.0）但内容变化：删掉 description
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v.as_object_mut().unwrap().remove("description");
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        assert!(
            info.description.is_some(),
            "应刷新回内置清单（description 恢复）"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：保留用户 enabled 启停状态 ----
    #[test]
    fn builtin_preserves_enabled_on_refresh() {
        let base = tmp_dir("builtin-enabled");
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "provider-ollama")
            .unwrap();
        let dir = base.join("provider-ollama");
        std::fs::create_dir_all(&dir).unwrap();
        // 旧版本 + 用户已禁用
        let mut v: serde_json::Value = serde_json::from_str(bp.manifest).unwrap();
        v["version"] = serde_json::json!("0.0.1");
        v["enabled"] = serde_json::json!(false);
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&v).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("index.mjs"), bp.entry).unwrap();

        seed_builtin_to(&base);
        let info = parse_plugin_info(&dir).expect("刷新后应可解析");
        let builtin_ver = manifest_version(bp.manifest).unwrap();
        assert_eq!(info.version, builtin_ver, "版本应刷新");
        assert!(!info.enabled, "刷新必须保留用户禁用状态");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 种子刷新：已最新（同版本同内容）→ 跳过（幂等）----
    #[test]
    fn builtin_skips_when_up_to_date() {
        let base = tmp_dir("builtin-skip");
        seed_builtin_to(&base); // 首次种子
        let bp = BUILTIN_PLUGINS
            .iter()
            .find(|b| b.id == "linter-win32")
            .unwrap();
        let dir = find_plugin_dir(&base, bp.id).unwrap();
        let before_manifest = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        let before_entry = std::fs::read_to_string(dir.join(bp.entry_name)).unwrap();
        seed_builtin_to(&base); // 二次种子
        let after_manifest = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        let after_entry = std::fs::read_to_string(dir.join(bp.entry_name)).unwrap();
        assert_eq!(before_manifest, after_manifest, "已最新不应覆盖清单");
        assert_eq!(before_entry, after_entry, "已最新不应覆盖入口");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- version_gt 段比较 ----
    #[test]
    fn version_gt_compares_segments() {
        assert!(version_gt("1.1.0", "1.0.9"));
        assert!(version_gt("2.0.0", "1.9.9"));
        assert!(version_gt("1.0.0", "0.0.1"));
        assert!(!version_gt("1.0.0", "1.0.0"));
        assert!(!version_gt("0.9.0", "1.0.0"));
        assert!(!version_gt("1.0.0", "1.0.1"));
    }

    // ---- 一键网页转插件：zip_directory → install_zip_to 全链路（web_to_plugin 产物契约）----
    #[test]
    fn web_tool_plugin_zip_pack_and_install() {
        let base = tmp_dir("webtool");
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();

        // 1) 复刻 web_to_plugin 生成的插件目录（manifest + index.mjs + dom.html + .contract.json）
        let id = "web-tool-1720000000000";
        let manifest = serde_json::json!({
            "id": id,
            "name": "网页工具插件",
            "version": "1.0.0",
            "type": "web-tool",
            "author": "WebToExeLhm",
            "description": "一键从网页提取的 DOM 工具插件",
            "entry": "index.mjs",
            "runtime": "node",
            "enabled": true,
            "methods": ["getDom"],
            "hostMinVersion": "6.2.0"
        });
        std::fs::write(
            src.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        std::fs::write(src.join("index.mjs"), b"// web-tool entry\n").unwrap();
        std::fs::write(src.join("dom.html"), b"<div>hello</div>").unwrap();
        std::fs::write(
            src.join(".contract.json"),
            br#"{"contractVersion":"0.1.0"}"#,
        )
        .unwrap();

        // 2) zip_directory 打包
        let zip = base.join("web-tool.zip");
        zip_directory(&src, &zip).expect("打包应成功");
        assert!(zip.is_file(), "zip 应落盘");

        // 3) install_zip_to 安装到独立 base（不污染真实插件目录）
        let install_base = base.join("plugins");
        let info = install_zip_to(&install_base, &zip).expect("安装应成功");
        assert_eq!(info.id, id);
        assert_eq!(info.plugin_type, "web-tool", "type 应映射为 web-tool");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.entry, "index.mjs");
        assert!(
            info.methods.contains(&"getDom".to_string()),
            "应声明 getDom"
        );
        assert!(info.enabled);

        // 4) 文件落盘且 dom.html 内容原样保留
        let installed = install_base.join(id);
        assert!(installed.join("index.mjs").is_file());
        assert!(installed.join(".contract.json").is_file());
        assert_eq!(
            std::fs::read_to_string(installed.join("dom.html")).unwrap(),
            "<div>hello</div>"
        );

        // 5) id 满足白名单（web-tool- 前缀 + 数字，字母/数字/连字符）
        assert!(valid_plugin_id(id));

        std::fs::remove_dir_all(&base).ok();
    }

    // ---- exe 转插件：skill 型契约全链路（复制 exe + manifest + index.mjs + 安装）----
    #[test]
    fn exe_to_plugin_skill_contract() {
        let base = tmp_dir("exetool");
        // 假 exe（任意字节：仅校验扩展名 + 复制，不执行）
        let exe = base.join("mytool.exe");
        std::fs::write(&exe, b"MZ fake exe").unwrap();

        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("我的工具".to_string()),
            Some("处理视频".to_string()),
            Some("-i in.mp4".to_string()),
            Some("skill".to_string()),
            None,
            None,
            None,
        )
        .expect("导入应成功");
        assert!(
            info.id.starts_with("local-tool-"),
            "id 应 local-tool- 前缀：{}",
            info.id
        );
        assert_eq!(info.plugin_type, "skill");
        assert_eq!(info.runtime, "node");
        assert_eq!(info.signature_status, "local", "宿主本地生成应写入 local 回执");
        assert_eq!(info.entry, "index.mjs");
        assert!(info.methods.contains(&"get_system_prompt".to_string()));
        assert!(info.methods.contains(&"runExe".to_string()));
        assert!(!info.methods.contains(&"getCompileArgs".to_string()));

        // exe 复制到 bin/ 且内容原样
        let dir = base.join(&info.id);
        assert!(dir.join("bin/mytool.exe").is_file(), "exe 应复制到 bin/");
        assert_eq!(
            std::fs::read(dir.join("bin/mytool.exe")).unwrap(),
            b"MZ fake exe"
        );
        assert!(dir.join("index.mjs").is_file());
        assert!(dir.join(".contract.json").is_file());

        // manifest 自定义字段 + systemPrompt 注入
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["exePath"], "bin/mytool.exe");
        assert_eq!(manifest["exeName"], "mytool.exe");
        assert_eq!(manifest["exeArgs"], "-i in.mp4");
        assert_eq!(manifest["toolType"], "skill");
        // V8.6：长任务超时由插件声明（默认 30s），并提供后台任务通道
        assert_eq!(manifest["timeoutMs"], 30000, "默认超时应为 30s 而非 5s");
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(
            idx.contains("manifest.timeoutMs"),
            "超时应从 plugin.json 读取"
        );
        assert!(idx.contains("runExeAsync"), "index.mjs 应含后台任务入口");
        assert!(idx.contains("pollExe"), "index.mjs 应含进度轮询");
        assert!(idx.contains("killExe"), "index.mjs 应含任务强杀");
        assert!(
            !idx.contains("const RUNEXE_TIMEOUT_MS = 5000"),
            "不得再写死 5 秒"
        );
        assert!(idx.contains("runExe"), "index.mjs 应含 runExe");
        assert!(
            idx.contains("child_process"),
            "index.mjs 应 import child_process"
        );
        assert!(idx.contains("我的工具"), "systemPrompt 应注入工具名");
        // 安全加固：危险命令硬拦截 + 铁律注入 + runExe 沙箱超时强杀
        assert!(idx.contains("DANGEROUS"), "index.mjs 应含危险命令清单");
        assert!(
            idx.contains("blocked: dangerous command"),
            "runExe 应硬拦截危险命令"
        );
        assert!(idx.contains("安全铁律"), "systemPrompt 应含安全铁律");
        // V6.3 安全加固：runExe 超时强杀（进程树）+ 危险清单补全
        assert!(
            idx.contains("RUNEXE_TIMEOUT_MS"),
            "index.mjs 应含超时强杀常量"
        );
        assert!(
            idx.contains("taskkill"),
            "index.mjs 超时应 taskkill /T 强杀进程树"
        );
        assert!(idx.contains("regsvr32"), "DANGEROUS 应含 regsvr32");
        assert!(idx.contains("certutil"), "DANGEROUS 应含 certutil");

        // 扫描可见
        let list = scan_plugins(&base);
        assert!(list.iter().any(|p| p.id == info.id));
        // 无残留 staging
        let staging = std::fs::read_dir(&base)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
            .count();
        assert_eq!(staging, 0, "不应残留 staging");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- exe 转插件：toolchain 型 methods 含 getCompileArgs + name 回退 ----
    #[test]
    fn exe_to_plugin_toolchain_methods() {
        let base = tmp_dir("exetool-tc");
        let exe = base.join("cc.exe");
        std::fs::write(&exe, b"MZ").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            None,
            None,
            Some("-O3".to_string()),
            Some("toolchain".to_string()),
            None,
            None,
            None,
        )
        .expect("导入应成功");
        assert_eq!(info.plugin_type, "toolchain");
        assert!(info.methods.contains(&"getCompileArgs".to_string()));
        assert!(info.methods.contains(&"runExe".to_string()));
        assert_eq!(info.name, "cc", "name 应回退为 exe 文件名（去 .exe）");
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- --help 参数解析：常见 GNU / 裸大写占位符格式 ----
    #[test]
    fn parse_help_args_common_formats() {
        let help = r#"
Usage: tool [options]

  -i, --input <FILE>    输入文件
  -o, --output PATH     输出文件
  -y, --yes             覆盖确认
      --quality=QUALITY 质量档位
  -h, --help            显示帮助
"#;
        let args = parse_help_args(help);
        let input = args
            .iter()
            .find(|a| a.flag == "--input")
            .expect("应解析 --input");
        assert_eq!(input.aliases, vec!["-i".to_string()]);
        assert_eq!(input.value.as_deref(), Some("FILE"));
        assert!(input.required, "<FILE> 的值必填");
        assert_eq!(input.desc, "输入文件");

        let output = args
            .iter()
            .find(|a| a.flag == "--output")
            .expect("应解析 --output");
        assert_eq!(output.value.as_deref(), Some("PATH"));
        assert!(!output.required, "裸大写占位符不强制必填");

        let yes = args
            .iter()
            .find(|a| a.flag == "--yes")
            .expect("应解析 --yes");
        assert!(yes.value.is_none());
        assert_eq!(yes.desc, "覆盖确认");

        let quality = args
            .iter()
            .find(|a| a.flag == "--quality")
            .expect("等号写法也应解析");
        assert_eq!(quality.value.as_deref(), Some("QUALITY"));
    }

    #[test]
    fn parse_help_args_ignores_non_option_lines() {
        let args = parse_help_args("Usage: tool\n\nExamples:\n  tool --input a\n");
        assert!(args.is_empty(), "非选项行不应被当成参数");
    }

    // ---- exe 转插件：拒绝非 exe / 不存在文件 ----
    #[test]
    fn exe_to_plugin_rejects_non_exe() {
        let base = tmp_dir("exetool-bad");
        let txt = base.join("notes.txt");
        std::fs::write(&txt, b"hi").unwrap();
        let err = exe_to_plugin_in(
            &base,
            txt.to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("非 exe 应报错");
        assert_eq!(err.code, "EXE_TOOL_SRC");
        let err2 = exe_to_plugin_in(
            &base,
            base.join("ghost.exe").to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("不存在应报错");
        assert_eq!(err2.code, "EXE_TOOL_SRC");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实环境：搜索 git 应命中（本机已安装），且命中项均为 console 子系统（可直接封装运行）。
    #[test]
    fn search_git_finds_console_exe() {
        let hits = search_local_exe_impl("git").expect("搜索 git 失败");
        assert!(!hits.is_empty(), "本机应能搜到 git");
        for h in &hits {
            let lower = h.path.to_lowercase();
            assert!(
                !crate::exe_analysis::is_gui_subsystem(&h.path),
                "git 应为 console 工具，而非 GUI：{}",
                lower
            );
        }
        assert!(
            hits.iter().any(|h| {
                h.name.to_lowercase().starts_with("git") || h.path.to_lowercase().contains("git")
            }),
            "命中项应包含 git"
        );
    }

    /// GUI 子系统程序（notepad.exe）：V6.5 起不再一刀切拒绝——未指定时自动升级 gui 模式；
    /// 显式 "cli" 才报 No CLI。
    #[test]
    fn exe_to_plugin_gui_auto_upgrade() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if !Path::new(gui).is_file() {
            return; // 非 Windows 跳过
        }
        let base = tmp_dir("exetool-gui");
        // 1) 未指定交互类型 + GUI 子系统 → 自动升级 gui（不再 EXE_NO_CLI）
        let info = exe_to_plugin_in(&base, gui, None, None, None, None, None, None, None)
            .expect("GUI 应自动升级为 gui 模式");
        assert_eq!(info.interaction_type, "gui", "GUI 子系统应自动标 gui");
        assert!(
            info.methods.contains(&"checkOutput".to_string()),
            "GUI 模式 methods 应含 checkOutput"
        );
        assert!(info.methods.contains(&"runExe".to_string()));
        // manifest 写入 interactionType=gui
        let dir = base.join(&info.id);
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["interactionType"], "gui");
        // index.mjs 注入 GUI 常量 + checkOutput + 启动探测
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(
            idx.contains("const IS_GUI = true"),
            "GUI 模式 IS_GUI 应为 true"
        );
        assert!(
            idx.contains("function checkOutput"),
            "index.mjs 应含 checkOutput"
        );
        assert!(
            idx.contains("GUI_LAUNCH_DETECT_MS"),
            "应含 GUI 启动探测常量"
        );
        assert!(idx.contains("launched"), "runExe 应返回 launched 标记");
        // systemPrompt 注入 GUI 指引
        assert!(idx.contains("GUI 交互铁律"), "systemPrompt 应含 GUI 铁律");
        assert!(
            idx.contains("open_app"),
            "systemPrompt 应指引用 open_app 启动"
        );
        assert!(
            idx.contains("wait_for_window"),
            "systemPrompt 应指引先等窗口出现"
        );
        assert!(
            idx.contains("desktop_snapshot"),
            "systemPrompt 应指引真实存在的桌面眼工具"
        );
        assert!(
            idx.contains("desktop_look"),
            "systemPrompt 应指引无 UIA 树时看图"
        );
        assert!(
            !idx.contains("wte_shot"),
            "不得再引用不存在的 wte_shot 工具"
        );
        assert!(
            !idx.contains("simulate_click"),
            "不得再引用不存在的 simulate_click 工具"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    /// 显式 interaction_type="cli" 但程序是 GUI 子系统 → 仍报 No CLI（用户明确要 CLI）。
    #[test]
    fn exe_to_plugin_explicit_cli_gui_rejected() {
        let gui = r"C:\Windows\System32\notepad.exe";
        if !Path::new(gui).is_file() {
            return; // 非 Windows 跳过
        }
        let base = tmp_dir("exetool-gui-cli");
        let err = exe_to_plugin_in(
            &base,
            gui,
            None,
            None,
            None,
            None,
            Some("cli".to_string()),
            None,
            None,
        )
        .expect_err("显式 cli + GUI 应报 No CLI");
        assert_eq!(err.code, "EXE_NO_CLI");
        std::fs::remove_dir_all(&base).ok();
    }

    /// GUI 模式参数注入 + 产物联动：manifest 写入 exeArgsTemplate/outputFiles，
    /// index.mjs 注入模板替换与 checkOutput 清单。
    #[test]
    fn exe_to_plugin_gui_template_and_output() {
        let base = tmp_dir("exetool-gui-tpl");
        let exe = base.join("mygui.exe");
        std::fs::write(&exe, b"MZ fake gui").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("GUI 工具".to_string()),
            None,
            None,
            None,
            Some("gui".to_string()),
            Some("--input {input} --output {output}".to_string()),
            Some(vec![
                "out/result.json".to_string(),
                "out/log.txt".to_string(),
            ]),
        )
        .expect("GUI 封装应成功");
        assert_eq!(info.interaction_type, "gui");
        assert_eq!(
            info.exe_args_template.as_deref(),
            Some("--input {input} --output {output}"),
            "exeArgsTemplate 应写入"
        );
        assert_eq!(info.output_files.len(), 2, "outputFiles 应写入");

        let dir = base.join(&info.id);
        let manifest: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(
            manifest["exeArgsTemplate"],
            "--input {input} --output {output}"
        );
        assert_eq!(manifest["outputFiles"].as_array().map(|a| a.len()), Some(2));
        let idx = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(idx.contains("EXE_ARGS_TEMPLATE"), "应含模板常量");
        assert!(
            idx.contains("--input {input} --output {output}"),
            "模板应注入"
        );
        assert!(idx.contains("resolveArgs"), "应含参数模板解析函数");
        assert!(idx.contains("OUTPUT_FILES"), "应含产物清单常量");
        assert!(idx.contains("out/result.json"), "产物清单应注入");
        std::fs::remove_dir_all(&base).ok();
    }

    /// 完整生成的 GUI index.mjs 必须是合法 JS（防转义错位：SYSTEM_PROMPT 含换行/引号/反斜杠，
    /// 若转义漏了会 SyntaxError，Node 启动即崩 → 未回握手）。用 node --check 实测。
    #[test]
    fn gui_index_mjs_is_valid_js() {
        let base = tmp_dir("exetool-gui-js");
        let exe = base.join("mygui.exe");
        std::fs::write(&exe, b"MZ fake gui").unwrap();
        let info = exe_to_plugin_in(
            &base,
            exe.to_str().unwrap(),
            Some("GUI 工具 \"with quotes\" & <angle>".to_string()),
            Some("用途：处理 {input} -> {output}（含特殊字符 \\ 与换行）".to_string()),
            None,
            None,
            Some("gui".to_string()),
            Some("--input {input} --output {output}".to_string()),
            Some(vec!["out/result.json".to_string()]),
        )
        .expect("GUI 封装应成功");
        let dir = base.join(&info.id);
        let idx_path = dir.join("index.mjs");
        let idx = std::fs::read_to_string(&idx_path).unwrap();

        // 用 node --check 验证 JS 语法（node 不在 PATH 时跳过，不阻断 CI）
        let _node_guard = node_guard();
        let node_check = std::process::Command::new("node")
            .args(["--check", idx_path.to_str().unwrap()])
            .output();
        if let Ok(output) = node_check {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            // 本仓库另有 abort/watchdog 测试会按进程名 kill，全量并行跑时可能误伤本测试的
            // node 子进程：表现为 exit=0xFFFFFFFF 且 stderr 全空。语法错误一定带 stderr，
            // 所以「无任何输出 + 异常退出」判为误伤并跳过，有输出则照常判失败。
            if !output.status.success() && stderr.trim().is_empty() && stdout.trim().is_empty() {
                eprintln!(
                    "[skip] node --check 子进程被并行测试的 kill 动作误伤（status={:?}，无输出）",
                    output.status
                );
            } else {
                assert!(
                    output.status.success(),
                    "GUI index.mjs 应为合法 JS：status={:?}\nstderr={stderr}\nstdout={stdout}\n---\n{idx}",
                    output.status
                );
            }
        } else {
            eprintln!("[skip] node 不在 PATH，跳过 JS 语法检查");
        }
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- V6.3 主脑自主吞噬：系统高危黑名单拦截（安全红线①，双保险） ----
    #[test]
    fn blacklist_rejects_system_tools() {
        // 纯函数：文件名（去扩展名、小写）命中黑名单（含 V6.3 补全的 LOLBins）
        for name in [
            "cmd.exe",
            "powershell.exe",
            "PWSh.EXE",
            "regedit.exe",
            "taskkill.exe",
            "diskpart.exe",
            "format.exe",
            "mshta.exe",
            "rundll32.exe",
            // V6.3 安全加固新增：脚本宿主 / 下载执行 / 改配置 / 服务计划任务
            "wscript.exe",
            "cscript.exe",
            "regsvr32.exe",
            "certutil.exe",
            "bitsadmin.exe",
            "schtasks.exe",
            "forfiles.exe",
            "wmic.exe",
            "sc.exe",
            "net.exe",
            "dism.exe",
            "sfc.exe",
            "vssadmin.exe",
            "wbadmin.exe",
            "gpedit.exe",
            "cacls.exe",
            "mklink.exe",
            "reg.exe",
            "psexec.exe",
        ] {
            assert!(is_blacklisted_exe(name), "{name} 应在黑名单");
        }
        // 安全工具不受影响
        for name in [
            "ffmpeg.exe",
            "node.exe",
            "git.exe",
            "Trae.exe",
            "code.exe",
            "python.exe",
        ] {
            assert!(!is_blacklisted_exe(name), "{name} 不应在黑名单");
        }
        // 入口统一拦截：exe_to_plugin_in 对黑名单 exe 直接拒绝（第一道保险）
        let base = tmp_dir("blacklist");
        let cmd = base.join("cmd.exe");
        std::fs::write(&cmd, b"MZ fake").unwrap();
        let err = exe_to_plugin_in(
            &base,
            cmd.to_str().unwrap(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .expect_err("黑名单 exe 应被 exe_to_plugin_in 拒绝");
        assert_eq!(err.code, "EXE_TOOL_BLACKLIST");
        // confirm_auto_install_in 复验黑名单（第二道保险：即使绕过搜索直接确认也被拒）
        let err2 = confirm_auto_install_in(&base, cmd.to_str().unwrap())
            .expect_err("confirm_auto_install 应复验黑名单");
        assert_eq!(err2.code, "EXE_TOOL_BLACKLIST");
        // 非黑名单正常 exe 可被 confirm 封装（路径存在性校验后续由 exe_to_plugin_in 承担）
        let ok = base.join("ffmpeg.exe");
        std::fs::write(&ok, b"MZ fake").unwrap();
        let info =
            confirm_auto_install_in(&base, ok.to_str().unwrap()).expect("非黑名单 exe 应封装成功");
        assert!(info.id.starts_with("local-tool-"));
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- Agent Reach（V8.0）：API 插件生成 + DPAPI 密钥保险箱 ----

    /// REST API → 插件：plugin.json 含 type=api/apiKind/endpoint/credentialRef，
    /// 且**绝不明文**出现 Key；index.mjs 用 fetch + 读 WTE_PLUGIN_SECRET；密文落盘到 secrets/。
    #[test]
    fn api_to_plugin_rest_clean_manifest_and_secret() {
        let base = tmp_dir("api-rest");
        const KEY: &str = "sk-secret-123456";
        let info = api_to_plugin_in(
            &base,
            "https://api.xxx.com/v1",
            "rest",
            Some("天气服务".into()),
            Some("测试 REST API".into()),
            Some(KEY.into()),
        )
        .expect("rest API 应封装成功");

        assert_eq!(info.plugin_type, "api", "插件类型应为 api");
        assert_eq!(info.signature_status, "local", "宿主本地生成应写入 local 回执");
        assert!(
            info.id.starts_with("local-api-"),
            "id 应为 local-api-*：{}",
            info.id
        );

        // plugin.json：结构 + 无明文 Key
        let manifest_raw =
            std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap();
        assert!(
            !manifest_raw.contains(KEY),
            "plugin.json 绝不允许出现明文 API Key"
        );
        let m: serde_json::Value = serde_json::from_str(&manifest_raw).unwrap();
        assert_eq!(m["type"], "api");
        assert_eq!(m["apiKind"], "rest");
        assert_eq!(m["endpoint"], "https://api.xxx.com/v1");
        assert_eq!(m["credentialKind"], "dpapi");
        assert!(
            m["credentialRef"].as_str().unwrap().contains("secrets/"),
            "credentialRef 应指向 secrets/：{}",
            m["credentialRef"]
        );
        assert_eq!(m["runtime"], "node", "适配器跑 Node");
        assert_eq!(m["entry"], "index.mjs");

        // index.mjs：fetch 形态 + 安全注释
        let adapter = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(adapter.contains("callApi"), "适配器应实现 callApi");
        assert!(adapter.contains("fetch("), "REST 形态应使用全局 fetch");
        assert!(
            adapter.contains("WTE_PLUGIN_SECRET"),
            "适配器应引用 WTE_PLUGIN_SECRET"
        );
        assert!(adapter.contains("Authorization"), "应注入 Bearer 头");
        assert!(!adapter.contains(KEY), "适配器源码绝不允许内嵌明文 Key");

        // 密钥密文落盘：存在、非空、不含明文（DPAPI 密文是二进制）
        let secret_path = secret_dir().join(format!("{}.bin", info.id));
        assert!(secret_path.exists(), "secrets/<id>.bin 应已落盘");
        let cipher = std::fs::read(&secret_path).unwrap();
        assert!(!cipher.is_empty(), "密文不能为空");
        assert!(
            !cipher.windows(KEY.len()).any(|w| w == KEY.as_bytes()),
            "密文文件绝不允许含明文 Key 子串"
        );

        // 清理：临时插件目录 + 真实 secrets 文件
        std::fs::remove_dir_all(&base).ok();
        secret_clear(&info.id);
    }

    /// MCP 启动命令 → 插件：index.mjs 必须是真 JSON-RPC stdio 客户端（initialize/tools/list/tools/call）。
    #[test]
    fn api_to_plugin_mcp_generates_spawn_adapter() {
        let base = tmp_dir("api-mcp");
        let info = api_to_plugin_in(
            &base,
            "npx -y @modelcontextprotocol/server-filesystem ./data",
            "mcp",
            None,
            None,
            None,
        )
        .expect("mcp 应封装成功");
        assert_eq!(info.plugin_type, "api");
        let m: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(m["apiKind"], "mcp");
        assert_eq!(m["runtime"], "node");

        let adapter = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(
            adapter.contains("child_process"),
            "MCP 形态应 import child_process"
        );
        assert!(adapter.contains("spawn("), "MCP 形态应使用 spawn");
        assert!(adapter.contains("DANGEROUS"), "应带危险命令黑名单");
        assert!(adapter.contains("blocked: dangerous"), "应拦截危险命令");
        assert!(adapter.contains("initialize"), "必须做 MCP initialize 握手");
        assert!(adapter.contains("tools/list"), "必须支持 tools/list");
        assert!(adapter.contains("tools/call"), "必须支持 tools/call");
        assert!(adapter.contains("jsonrpc"), "必须是 JSON-RPC 2.0 帧");
        assert!(
            !adapter.contains("timeout 5000ms"),
            "旧实现「等 5 秒抓 stdout」必须移除"
        );
        assert!(
            adapter.contains("get_system_prompt"),
            "应实现 get_system_prompt"
        );

        std::fs::remove_dir_all(&base).ok();
    }

    /// DPAPI 加解密往返：加密后能还原原文（Windows 专属；非 Windows 不编这个测试）。
    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_preserves_secret() {
        let plain = "sk-roundtrip-测试密钥-xyz";
        let cipher = dpapi_encrypt(plain.as_bytes()).expect("加密不应失败");
        assert!(!cipher.is_empty());
        let dec = dpapi_decrypt(&cipher).expect("解密不应失败");
        assert_eq!(String::from_utf8(dec).unwrap(), plain, "往返应还原原文");
        assert!(
            !cipher.windows(plain.len()).any(|w| w == plain.as_bytes()),
            "密文不应含明文子串"
        );
    }

    /// 生成的 index.mjs 必须通过 `node --check`（真实语法可解析），REST + MCP 双形态都验。
    /// node 缺失时跳过（不因测试机无 node 而失败）。
    #[test]
    fn api_adapter_passes_node_syntax_check() {
        // node 可用性探测
        let has_node = std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !has_node {
            eprintln!("node 不在 PATH，跳过 index.mjs 语法检查");
            return;
        }

        for (kind, ep) in [
            ("rest", "https://api.xxx.com/v1"),
            (
                "mcp",
                "npx -y @modelcontextprotocol/server-filesystem ./data",
            ),
        ] {
            let _node_guard = node_guard();
            let base = tmp_dir(&format!("api-syntax-{kind}"));
            let info = api_to_plugin_in(&base, ep, kind, None, None, None).expect("应生成插件");
            let mjs = base.join(&info.id).join("index.mjs");
            let out = std::process::Command::new("node")
                .arg("--check")
                .arg(&mjs)
                .output()
                .expect("node --check 应可执行");
            assert!(
                out.status.success(),
                "{kind} 适配器 node --check 失败：{}",
                String::from_utf8_lossy(&out.stderr)
            );
            std::fs::remove_dir_all(&base).ok();
        }
    }

    // ---- Self-Improving 级别二 · 组合技能自组装 ----
    #[test]
    fn combo_assemble_creates_skill_plugin() {
        let base = tmp_dir("combo-assemble");
        let steps = vec![
            ComboStep {
                name: "apply_patch".into(),
                args: serde_json::json!({"path": "src/main.cpp", "patch": "SEARCH\nREPLACE"}),
            },
            ComboStep {
                name: "write_file".into(),
                args: serde_json::json!({"code": "int main(){}"}),
            },
            ComboStep {
                name: "compile".into(),
                args: serde_json::json!({}),
            },
        ];
        let info = assemble_combo_skill_in(
            &base,
            "Qt 编译报错修复 SOP",
            "复现 Qt 修复路径",
            "做一个 Qt 程序",
            &steps,
        )
        .expect("组装应成功");
        assert_eq!(info.plugin_type, "skill");
        assert_eq!(info.signature_status, "local", "宿主本地组装应写入 local 回执");
        assert!(info.id.starts_with("combo-"), "id 应为 combo- 前缀");

        let manifest: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["type"], "skill");
        assert_eq!(manifest["combo"], true, "应打 combo 标记");
        assert_eq!(manifest["comboStepCount"], 3);
        assert_eq!(manifest["methods"][0], "get_system_prompt");
        assert_eq!(manifest["methods"][1], "runSteps");

        let mjs = std::fs::read_to_string(base.join(&info.id).join("index.mjs")).unwrap();
        assert!(
            mjs.contains("get_system_prompt"),
            "应实现 get_system_prompt"
        );
        assert!(mjs.contains("runSteps"), "应实现 runSteps");
        assert!(mjs.contains("apply_patch"), "应内嵌步骤名");
        assert!(mjs.contains("STEPS"), "应内嵌 STEPS 数组");
        assert!(mjs.contains("组合技能"), "应内嵌组合技能提示");

        assert!(
            base.join(&info.id).join(".contract.json").is_file(),
            "应有安装回执"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn combo_assemble_rejects_empty_steps() {
        let base = tmp_dir("combo-empty");
        let err = assemble_combo_skill_in(&base, "空技能", "", "", &[]).unwrap_err();
        assert_eq!(
            err.code, "COMBO_EMPTY_STEPS",
            "空步骤应报 COMBO_EMPTY_STEPS"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    /// 真实端到端（REST）：生成插件 → 真实 spawn node 适配器（注入 WTE_PLUGIN_SECRET）→
    /// 真实 JSON-RPC 调 callApi → 命中本地 HTTP 端点，服务器端确认收到 Bearer 密钥注入。
    #[test]
    fn api_end_to_end_rest_callapi_hits_local_server_with_bearer() {
        use std::io::Read;
        use std::net::TcpListener;

        // node 不可用则跳过（不因测试机无 node 失败）。拿 node 锁避开 abort 用例的 node.exe 强杀。
        let _node_guard = node_guard();
        if !std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            eprintln!("node 不在 PATH，跳过 REST 端到端");
            return;
        }

        // 1) 本地 HTTP 端点：读满请求头，记录 Authorization，回 JSON
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地端口");
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("接受连接");
            let mut req = Vec::new();
            let mut buf = [0u8; 2048];
            // 读到请求头结束（\r\n\r\n），GET 无 body
            loop {
                let n = sock.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if req.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let req = String::from_utf8_lossy(&req).to_string();
            let auth = req
                .lines()
                .find(|l| l.to_lowercase().starts_with("authorization:"))
                .map(|l| l.trim().to_string())
                .unwrap_or_default();
            let body = r#"{"pong":true,"echo":"e2e"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes());
            (auth, req)
        });

        const KEY: &str = "sk-e2e-secret-xyz";
        let base = tmp_dir("e2e-rest");
        let info = api_to_plugin_in(
            &base,
            &format!("http://{addr}/v1"),
            "rest",
            Some("端到端".into()),
            None,
            Some(KEY.into()),
        )
        .expect("应生成插件");

        // 2) 真实 spawn node 适配器（镜像 plugin_runtime：cwd=插件目录 + WTE_PLUGIN_SECRET）
        let entry = base.join(&info.id).join("index.mjs");
        let mut child = std::process::Command::new("node")
            .arg(&entry)
            .current_dir(base.join(&info.id))
            .env("WTE_PLUGIN_SECRET", KEY)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn node 适配器");

        // 3) 发 JSON-RPC：callApi GET /ping
        {
            use std::io::Write;
            let mut stdin = child.stdin.take().unwrap();
            writeln!(
                stdin,
                r#"{{"id":1,"method":"callApi","params":{{"method":"GET","path":"/ping"}}}}"#
            )
            .unwrap();
        }

        // 4) 读响应
        let stdout = child.stdout.take().unwrap();
        let mut line = String::new();
        {
            use std::io::{BufRead, BufReader};
            BufReader::new(stdout)
                .read_line(&mut line)
                .expect("读响应行");
        }
        let resp: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["ok"], true, "callApi 应成功：{line}");
        assert_eq!(resp["result"]["status"], 200);
        assert_eq!(
            resp["result"]["json"]["pong"], true,
            "应拿到服务器回显：{line}"
        );

        // 5) 服务器端确认 Bearer 注入生效
        let (auth, req) = server.join().expect("服务器线程");
        assert!(
            auth.contains(&format!("Bearer {KEY}")),
            "适配器应注入 Bearer 密钥，实际：{auth}"
        );
        assert!(
            req.to_lowercase().contains("get /v1/ping"),
            "应请求 /v1/ping：{req}"
        );

        // 6) 清理
        let _ = child.kill();
        let _ = child.wait();
        std::fs::remove_dir_all(&base).ok();
        secret_clear(&info.id);
    }

    /// 真实端到端（MCP）：生成 mcp 插件 → spawn 适配器 → callApi 捕获子进程 stdout。
    #[test]
    fn api_end_to_end_mcp_real_jsonrpc() {
        let _node_guard = node_guard();
        if !std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            eprintln!("node 不在 PATH，跳过 MCP 端到端");
            return;
        }
        let base = tmp_dir("e2e-mcp");
        // 最小可用的 MCP 服务（stdio + NDJSON JSON-RPC）：初始化 / tools/list / tools/call。
        let server = base.join("fake-mcp.mjs");
        std::fs::write(
            &server,
            r#"import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") {
    reply({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-mcp", version: "1" } });
  } else if (m.method === "tools/list") {
    reply({ tools: [{ name: "echo", description: "echo back", inputSchema: { type: "object" } }] });
  } else if (m.method === "tools/call") {
    reply({ content: [{ type: "text", text: "42:" + m.params.name }] });
  }
});
"#,
        )
        .unwrap();
        let endpoint = format!("node {}", server.display());
        let info =
            api_to_plugin_in(&base, &endpoint, "mcp", None, None, None).expect("生成 mcp 插件");
        let entry = base.join(&info.id).join("index.mjs");
        let mut child = std::process::Command::new("node")
            .arg(&entry)
            .current_dir(base.join(&info.id))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn 适配器");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut reader = {
            use std::io::BufReader;
            BufReader::new(stdout)
        };
        let mut call = |id: u32, params: &str| -> serde_json::Value {
            use std::io::{BufRead, Write};
            writeln!(
                stdin,
                r#"{{"id":{id},"method":"callApi","params":{params}}}"#
            )
            .unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).expect("读响应行");
            serde_json::from_str(line.trim())
                .unwrap_or_else(|e| panic!("响应不是 JSON：{line}（{e}）"))
        };

        let list = call(1, r#"{"method":"tools/list"}"#);
        assert_eq!(list["result"]["ok"], true, "tools/list 应成功：{list}");
        assert!(
            list["result"]["json"]["tools"][0]["name"].as_str() == Some("echo"),
            "应拿到 tools/list 结果：{list}"
        );

        let invoked = call(2, r#"{"tool":"echo","arguments":{}}"#);
        assert_eq!(
            invoked["result"]["ok"], true,
            "tools/call 应成功：{invoked}"
        );
        assert!(
            invoked["result"]["json"]["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .contains("42:echo"),
            "应拿到 tools/call 结果：{invoked}"
        );
        let _ = child.kill();
        let _ = child.wait();
        std::fs::remove_dir_all(&base).ok();
    }

    /// 回归（Rust #2）：插件 id 带路径穿越字符必须被拒，绝不落到 secrets 目录之外。
    #[test]
    fn secret_path_rejects_traversal() {
        for bad in ["../x", "..\\x", "a/b", "a\\b", "../../etc/passwd", "", " ", "a b", ".", ".."] {
            assert!(
                secret_path(bad).is_err(),
                "非法插件 id 必须拒绝：{bad:?}"
            );
        }
        // 合法 id 能落到 secrets/<id>.bin（文件名含 id，无路径分隔）
        let ok = secret_path("plugin-alpha-1").expect("合法 id 必须通过");
        assert!(
            ok.ends_with("plugin-alpha-1.bin"),
            "路径异常：{}",
            ok.display()
        );
    }

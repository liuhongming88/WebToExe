    use super::*;

    fn mk_provider(id: &str, model: &str, key: &str) -> Provider {
        Provider {
            id: id.to_string(),
            name: id.to_string(),
            base_url: format!("https://{id}.example.com/v1"),
            api_key: key.to_string(),
            model: model.to_string(),
            api_kind: "openai".to_string(),
        }
    }

    fn mk_local(id: &str, model: &str) -> Provider {
        Provider {
            id: id.to_string(),
            name: id.to_string(),
            base_url: DEFAULT_BASE_URL.to_string(),
            api_key: LOCAL_PLACEHOLDER_KEY.to_string(),
            model: model.to_string(),
            api_kind: "openai".to_string(),
        }
    }

    #[test]
    fn dedupe_local_gateway_merges_same_addr_same_model() {
        // dsh（后端播种）+ dsh-free（扩展中心注入）同址同模型 → 只留一条
        let mut list = vec![mk_local("dsh", "auto"), mk_local("dsh-free", "auto")];
        dedupe_local_gateway(&mut list, "dsh");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "dsh");
    }

    #[test]
    fn dedupe_local_gateway_keeps_active_one() {
        // 激活项靠后也要保留激活的那条，不能把它删掉
        let mut list = vec![mk_local("dsh", "auto"), mk_local("dsh-free", "auto")];
        dedupe_local_gateway(&mut list, "dsh-free");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "dsh-free");
    }

    #[test]
    fn dedupe_local_gateway_keeps_distinct_models_and_external() {
        // 同址不同模型、以及外部地址都不能被误删
        let mut list = vec![
            mk_local("dsh", "auto"),
            mk_local("dsh-x", "glm-4-flash"),
            mk_provider("ext", "deepseek-chat", "sk-ext"),
        ];
        dedupe_local_gateway(&mut list, "dsh");
        assert_eq!(list.len(), 3);
    }

    #[test]
    fn auto_route_multimodal_prefers_vision_model() {
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.providers = vec![
            mk_provider("text-only", "deepseek-chat", "sk-text"),
            mk_provider("vision", "Qwen2.5-VL-72B-Instruct", "sk-vision"),
        ];
        let picked = auto_pick_provider(&cfg, "帮我识别这张图片里的文字").unwrap();
        assert_eq!(picked.id, "vision");
    }

    #[test]
    fn auto_route_text_uses_all_candidates_in_order() {
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.providers = vec![
            mk_provider("auto-test-a", "deepseek-chat", "sk-a"),
            mk_provider("auto-test-b", "glm-4-flash", "sk-b"),
        ];
        // 无健康度记录 → 按配置顺序取第一条（文本任务不强制 vision）
        let picked = auto_pick_provider(&cfg, "写一个 C++ 冒泡排序").unwrap();
        assert_eq!(picked.id, "auto-test-a");
    }

    #[test]
    fn auto_route_rotates_through_channels() {
        // 自动 = 轮询：连续调用必须轮到不同通道，绝不能永远压在配置顺序第一条上
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.providers = vec![
            mk_provider("rot-a", "model-a", "sk-a"),
            mk_provider("rot-b", "model-b", "sk-b"),
            mk_provider("rot-c", "model-c", "sk-c"),
        ];
        let mut seen: HashSet<String> = HashSet::new();
        for _ in 0..12 {
            let r = auto_route_cfg(&cfg, "写个排序");
            seen.insert(r.active_provider_id.clone());
        }
        // 轮询游标是全局共享的（其它测试也会推进它），所以不断言「第几次轮到谁」，
        // 只锁两件真事：① 不能永远压在第一条 ② 环一次就覆盖全部通道
        assert!(seen.len() >= 2, "多次调用不能总是同一条通道，实际 {seen:?}");
        assert!(
            seen.iter().all(|id| id.starts_with("rot-")),
            "路由结果必须来自本测试的三条通道，实际 {seen:?}"
        );
        let ring = auto_channel_ring(&cfg);
        let ids: HashSet<&str> = ring.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ring.len(), 3, "环必须包含全部三条通道");
        assert_eq!(ids.len(), 3, "环里三条通道各不相同");
    }

    #[test]
    fn blocked_channel_is_skipped_in_ring() {
        // 402 被冻结的通道，下一次轮询必须跳过它
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.providers = vec![
            mk_provider("blk-a", "model-a", "sk-a"),
            mk_provider("blk-b", "model-b", "sk-b"),
        ];
        block_provider("blk-a");
        for _ in 0..4 {
            let ring = auto_channel_ring(&cfg);
            assert!(!ring.is_empty(), "不能因为冻结就空转");
            assert!(
                ring.iter().all(|p| p.id != "blk-a"),
                "冻结通道不应出现在轮询环里"
            );
        }
        unblock_provider("blk-a");
        assert!(!is_provider_blocked("blk-a"), "成功解冻后应恢复可选");
    }

    #[test]
    fn block_state_persists_to_disk() {
        // 「下次跳过」必须跨进程有效：只存内存的话，重启后第一条请求又会撞欠费通道
        let id = "persist-test-channel";
        block_provider(id);
        assert!(
            load_blocks().contains_key(id),
            "冻结必须落盘，否则重启后跳不过去"
        );
        unblock_provider(id);
        assert!(
            !load_blocks().contains_key(id),
            "解冻也要落盘，否则重启又变回冻结"
        );
    }

    #[test]
    fn provider_score_penalizes_net_failures() {
        // 净失败必须低于「从没试过」：否则两者同为 0 分，并列时永远选第一条欠费通道
        record_api_provider("score-bad", false, 5000);
        record_api_provider("score-bad", false, 5000);
        assert!(
            provider_score("score-bad") < provider_score("score-never-tried"),
            "两次失败的通道必须低于从未尝试的通道"
        );
        record_api_provider("score-bad", true, 300);
        record_api_provider("score-bad", true, 300);
        record_api_provider("score-bad", true, 300);
        assert!(
            provider_score("score-bad") > provider_score("score-never-tried"),
            "恢复成功后应重新可用"
        );
    }

    #[test]
    fn multimodal_and_vision_heuristics() {
        assert!(is_multimodal_request("识别这张图片的文字"));
        assert!(is_multimodal_request("data:image/png;base64,xxxx"));
        assert!(!is_multimodal_request("写一个排序算法"));
        assert!(model_supports_vision("Qwen2.5-VL-72B-Instruct"));
        assert!(model_supports_vision("gpt-4o"));
        assert!(!model_supports_vision("deepseek-chat"));
        assert!(!model_supports_vision("glm-4-flash"));
    }

    /// 工具参数里的代码要能「边生成边解出来」：模型吐半截 JSON 也要出得到代码前缀
    #[test]
    fn streaming_param_reads_partial_json_string() {
        let full = r##"{"path":"src/main.cpp","code":"#include <iostream>\nint main(){return 0;}\n"}"##;
        assert_eq!(
            streaming_param(full, &["code"]).as_deref(),
            Some("#include <iostream>\nint main(){return 0;}\n")
        );
        // 半截：字符串还没闭合，已到达的部分照样要拿到（终端靠这个往上滚）
        let partial = r##"{"path":"src/main.cpp","code":"#include <iostream>\nint ma"##;
        assert_eq!(
            streaming_param(partial, &["code"]).as_deref(),
            Some("#include <iostream>\nint ma")
        );
        // 键名还没到：不产出（避免把 path 当代码刷屏）
        assert_eq!(streaming_param(r##"{"path":"src/ma"##, &["code"]), None);
        assert!(is_code_tool("write_file"));
        assert!(!is_code_tool("read_file"));
    }

    /// 回归：网页兜底必须按技能语言走。儿童模式/大屏是 H5，此前硬编码 C++ 提示词 +
    /// extract_cpp，导致「API 返回中没有找到 C++ 代码块」而生成失败。
    #[test]
    fn fallback_code_system_routes_by_language() {
        let (sys, lang, label) = fallback_code_system(Some("html"));
        assert!(sys.contains("HTML5"), "H5 必须用前端提示词");
        assert_eq!(lang, "html");
        assert_eq!(label, "HTML");
        let html = "<!DOCTYPE html><html><body>hi</body></html>";
        let reply = format!("```html\n{html}\n```");
        assert_eq!(extract_dev_code(&reply, lang).as_deref(), Some(html));
        // 模型偶尔省略围栏：整段纯 HTML 也要能识别（looks_code 分支）
        assert_eq!(extract_dev_code(html, lang).as_deref(), Some(html));

        let (py_sys, py_lang, _) = fallback_code_system(Some("python"));
        assert!(py_sys.contains("Python 程序员"));
        assert_eq!(py_lang, "python");
        assert_eq!(
            extract_dev_code("```python\nprint(1)\n```", py_lang).as_deref(),
            Some("print(1)")
        );

        // 缺省/未知语言保持旧行为：C++ 提示词 + 多文件提取
        let (cpp_sys, cpp_lang, cpp_label) = fallback_code_system(None);
        assert!(cpp_sys.contains("C++17"));
        assert_eq!(cpp_lang, "cpp");
        assert_eq!(cpp_label, "C++");
        assert_eq!(fallback_code_system(Some("H5")).1, "html");
        assert_eq!(fallback_code_system(Some("weird")).1, "cpp");
    }

    /// 聚合器：无本地技能、无外部插件 → 只有基础协议 + 技能上下文说明，不出现空章节。
    #[test]
    fn aggregate_with_no_skills_keeps_base_only() {
        let out = aggregate_system_prompt("BASE", "", &[], &[]);
        assert!(out.starts_with("BASE"));
        assert!(out.contains("【技能上下文"));
        assert!(!out.contains("## 本地技能"));
        assert!(!out.contains("## 外部技能插件"));
    }

    /// 聚合器：有项目指令（AGENTS.md 指令链）→ 紧跟 base 注入「项目指令」节；空指令 → 不注入。
    #[test]
    fn aggregate_injects_project_instructions_when_present() {
        let out = aggregate_system_prompt("BASE", "## 全局约定\n只用系统字体", &[], &[]);
        assert!(out.starts_with("BASE"));
        assert!(out.contains("【项目指令"));
        assert!(out.contains("只用系统字体"));
        let empty = aggregate_system_prompt("BASE", "", &[], &[]);
        assert!(!empty.contains("【项目指令"));
    }

    // —— 空项目状态注入（防呆护栏）：project_has_code 判定 + 标记常量 ——

    /// 标记常量：必须包含「当前项目为空」字样，主脑据此走「从零新建」分支。
    #[test]
    fn empty_project_marker_mentions_empty_state() {
        assert!(EMPTY_PROJECT_MARKER.contains("当前项目为空"));
        assert!(EMPTY_PROJECT_MARKER.starts_with("[系统状态："));
    }

    /// 空目录 / 不存在目录 → 视为空项目（无代码文件）。
    #[test]
    fn project_has_code_empty_dir_is_false() {
        let dir = tempdir();
        assert!(!project_has_code(&dir));
        let missing = dir.join("no_such_sub");
        assert!(!project_has_code(&missing));
    }

    /// 只有非代码文件（readme / 数据 / 配置）→ 仍视为空项目。
    #[test]
    fn project_has_code_non_code_files_is_false() {
        let dir = tempdir();
        std::fs::write(dir.join("README.md"), "# hello").unwrap();
        std::fs::write(dir.join("data.json"), "{}").unwrap();
        std::fs::write(dir.join("config.toml"), "x = 1").unwrap();
        assert!(!project_has_code(&dir));
    }

    /// 根目录直接有代码文件 → 非空。
    #[test]
    fn project_has_code_root_code_file_is_true() {
        let dir = tempdir();
        std::fs::write(dir.join("main.cpp"), "int main() { return 0; }").unwrap();
        assert!(project_has_code(&dir));
    }

    // —— @员工 前缀不参与意图判定（真机 bug 回归）——
    // 现象：用户发「@Coder 写一个 C++ 控制台 Hello World，编译成 exe 并运行一遍验证」，
    // 平台判成「闲聊 / 讨论（不写盘、不编译）」，代码根本不落地。

    #[test]
    fn strip_at_prefix_removes_mentions_only() {
        assert_eq!(strip_at_prefix("@Coder 写个贪吃蛇"), "写个贪吃蛇");
        assert_eq!(strip_at_prefix("@技术 @Coder 写个贪吃蛇"), "写个贪吃蛇");
        // 正文里的 @ 不动（不是前缀就不该剥）
        assert_eq!(strip_at_prefix("把文件发到 @张三 邮箱"), "把文件发到 @张三 邮箱");
    }

    #[test]
    fn build_verb_detected_behind_mention() {
        assert!(starts_with_build_verb("@Coder 写个贪吃蛇"));
        assert!(starts_with_build_verb("@UI 帮我做个数据大屏"));
        // 装配评估不是构建动词开头，不能被当成写码
        assert!(!starts_with_build_verb("oc ferry 这类项目要接入免费模型池"));
    }

    #[test]
    fn local_intent_code_behind_mention() {
        let out = local_intent("@Coder 写一个 C++ 控制台 Hello World，编译成 exe 并运行一遍验证");
        assert_eq!(out.intent_type, "code", "带 @ 前缀的写码需求必须判 code");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.ui_type, "console");
    }

    #[test]
    fn local_intent_research_still_research() {
        let out = local_intent("oc ferry 这类项目要接入免费模型池，关键只看三点");
        assert_eq!(out.intent_type, "research");
    }

    /// 代码文件藏在深层子目录（含隐藏目录）→ 递归识别非空。
    #[test]
    fn project_has_code_nested_code_file_is_true() {
        let dir = tempdir();
        let nested = dir.join("src").join("deep").join("lib");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("mod.rs"), "pub fn f() {}").unwrap();
        assert!(project_has_code(&dir));
    }

    /// 扩展名大小写不敏感（.CPP / .Ts 也算代码）。
    #[test]
    fn project_has_code_case_insensitive_ext() {
        let dir = tempdir();
        std::fs::write(dir.join("a.CPP"), "int main(){}").unwrap();
        assert!(project_has_code(&dir));
        let dir2 = tempdir();
        std::fs::write(dir2.join("b.Ts"), "let x = 1;").unwrap();
        assert!(project_has_code(&dir2));
    }

    /// 临时目录助手：独立唯一路径，测试结束清理。
    fn tempdir() -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "wte_empty_proj_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&base).unwrap();
        base
    }

    /// 账本生死线：**失败路径也要落一行**，且同一任务只落一次、带真实 tokens。
    /// 这条测试直接打落账口，不依赖网络与模型，能证明"预算开着账本全空"不再发生。
    #[test]
    fn ledger_failure_path_lands_exactly_one_row_with_tokens() {
        let dir = tempdir();
        let path = dir.join("tasks.jsonl");
        let cfg = crate::kernel::config::KernelConfig {
            enabled: true,
            ..Default::default()
        };
        let root = dir.join("task_root_0001");
        std::fs::create_dir_all(&root).unwrap();

        let snap = crate::kernel::budget::BudgetSnapshot {
            limits: crate::kernel::budget::BudgetLimits::default(),
            spent: crate::kernel::budget::BudgetSpent {
                tokens_in: 1200,
                tokens_out: 800,
                rounds: 2,
                wall_ms: 4_000,
                cost_cents: 0,
            },
            ratio: 0.01,
            exhausted: None,
        };

        let cell = ledger_cell();
        ledger_note(&cell, crate::route::complexity::ModelTier::Strong, Some(snap));
        // 失败分支落账（上游 402 这类真实中止）
        ledger_write_to(
            &path,
            &cell,
            &cfg,
            "做一个待办事项网页",
            &root,
            false,
            "aborted:PROVIDER_HTTP_402",
        );
        // 之后成功分支再落一次：必须被去重，不能双写
        ledger_write_to(
            &path,
            &cell,
            &cfg,
            "做一个待办事项网页",
            &root,
            true,
            "finished",
        );

        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 1, "同一任务只允许一行，实际: {text}");
        let v: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["stopReason"], "aborted:PROVIDER_HTTP_402");
        assert_eq!(v["tokens"], 2000, "tokens 必须带真实快照: {v}");
        assert_eq!(v["taskId"], "task_root_0001");
        assert_eq!(v["tier"], "strong");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// L6 默认关闭时也必须在账本留痕：开关只控制“强制预算/反思”，不控制记账。
    #[test]
    fn ledger_records_even_when_l6_disabled() {
        let dir = tempdir();
        let path = dir.join("tasks.jsonl");
        let cfg = crate::kernel::config::KernelConfig::default();
        assert!(!cfg.enabled, "默认必须是关闭，避免意外启用预算判停");
        let root = dir.join("task_root_disabled");
        std::fs::create_dir_all(&root).unwrap();

        let snap = crate::kernel::budget::BudgetSnapshot {
            limits: crate::kernel::budget::BudgetLimits::default(),
            spent: crate::kernel::budget::BudgetSpent {
                tokens_in: 300,
                tokens_out: 200,
                rounds: 1,
                wall_ms: 1_000,
                cost_cents: 0,
            },
            ratio: 0.001,
            exhausted: None,
        };
        let cell = ledger_cell();
        ledger_note(&cell, crate::route::complexity::ModelTier::Cheap, Some(snap));
        ledger_write_to(
            &path,
            &cell,
            &cfg,
            "做一个计算器",
            &root,
            true,
            "finished",
        );

        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 1, "L6 关闭也必须落一行，实际: {text}");
        let v: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(v["tokens"], 500, "关闭态也必须记真实 usage: {v}");
        assert_eq!(v["l6Enabled"], false);
        assert_eq!(v["tier"], "cheap");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn skill_meta(name: &str, title: &str, desc: &str) -> crate::skills::SkillMeta {
        crate::skills::SkillMeta {
            name: name.to_string(),
            title: title.to_string(),
            bytes: 0,
            language: "cpp".to_string(),
            description: desc.to_string(),
            version: String::new(),
            packaged: false,
            role: String::new(),
            workflow: String::new(),
            success_metrics: String::new(),
            invocation: "both".to_string(),
        }
    }

    fn plugin_meta(id: &str, name: &str, desc: &str) -> crate::plugin_runtime::SkillPluginMeta {
        crate::plugin_runtime::SkillPluginMeta {
            id: id.to_string(),
            name: name.to_string(),
            description: desc.to_string(),
        }
    }

    /// 聚合器：清单常驻（元数据），本地 + 外部按序拼接，触发标记 `[技能:xxx]` 都在。
    #[test]
    fn aggregate_merges_local_and_external() {
        let local = vec![
            skill_meta("cpp_gui", "C++ Win32 原生 GUI", "用 Win32 写原生窗口"),
            skill_meta("python", "Python 脚本", ""),
        ];
        let external = vec![plugin_meta("skill-calc", "计算器插件", "给主脑的计算规范")];
        let out = aggregate_system_prompt("BASE", "", &local, &external);
        assert!(out.starts_with("BASE"));
        // 顺序：基础 → 本地章节 → 外部章节
        let base_at = out.find("BASE").unwrap();
        let local_at = out.find("## 本地技能").unwrap();
        let ext_at = out.find("## 外部技能插件").unwrap();
        assert!(base_at < local_at && local_at < ext_at);
        // 常驻只列元数据：name/标题/描述/触发，不注入全文
        assert!(out.contains("### cpp_gui"));
        assert!(out.contains("C++ Win32 原生 GUI"));
        assert!(out.contains("用 Win32 写原生窗口"));
        assert!(out.contains("`[技能:cpp_gui]`"));
        assert!(out.contains("### python"));
        assert!(out.contains("（全文见 read_skill）")); // 空描述兜底
        assert!(out.contains("### skill-calc"));
        assert!(out.contains("给主脑的计算规范"));
        assert!(out.contains("`[技能:skill-calc]`"));
    }

    /// 聚合器核心：常驻清单**不含技能全文正文**（lazy load——只列元数据，不注入 read_skill 全文）。
    #[test]
    fn aggregate_keeps_metadata_not_fulltext() {
        let local = vec![skill_meta("cpp_gui", "C++ Win32 原生 GUI", "描述")];
        let out = aggregate_system_prompt("BASE", "", &local, &[]);
        // 技能全文正文绝不会出现在常驻清单里
        assert!(!out.contains("这是一段完整的技能方法论正文"));
        assert!(!out.contains("long full methodology body"));
    }

    /// 按需检测：只认 `[技能:xxx]` 标记且命中 known；裸名/未知名不误报。
    #[test]
    fn extract_skill_refs_matches_marker_only() {
        let known = vec!["cpp_gui".to_string(), "cpp_qt".to_string()];
        let refs = extract_skill_refs("我想用 [技能:cpp_gui] 来写", &known);
        assert_eq!(refs, vec!["cpp_gui".to_string()]);
        // 裸名不触发（避免 "python" 在普通句子里误报）
        assert!(extract_skill_refs("我想用 cpp_qt 来写", &known).is_empty());
        // 未知名不误报
        assert!(extract_skill_refs("用 [技能:nonexistent]", &known).is_empty());
    }

    /// selected 范围过滤：None=全量；Some=只匹配选中项。
    #[test]
    fn selected_filter_keeps_only_picked() {
        assert!(in_selected("cpp_gui", None));
        assert!(in_selected(
            "cpp_gui",
            Some(&["cpp_gui".to_string(), "python".to_string()])
        ));
        assert!(!in_selected("cpp_qt", Some(&["cpp_gui".to_string()])));
    }

    /// 专家救场超时判定：超时 / 网关未响应类错误才允许降级免费池，代码类错误必须原样上报。
    #[test]
    fn timeout_like_detects_gateway_timeouts_only() {
        let timeout = AppError::new("BRAIN_UNAVAILABLE", "请求超时（http://127.0.0.1:8787/v1）");
        assert!(is_timeout_like(&timeout));
        let no_code = AppError::new("API_FALLBACK_NO_CODE", "API 返回中没有找到 C++ 代码块");
        assert!(!is_timeout_like(&no_code));
        assert!(is_local_url("http://127.0.0.1:8787/v1"));
        assert!(is_local_url("http://localhost:8787/v1"));
        assert!(!is_local_url("https://api.openai.com/v1"));
    }

    /// 卡顿预算按端点分流：
    /// 内置免 Key 网关（127.0.0.1:8787）只是透传远端上游，按远端 45s 档，
    /// 避免 DeepSeek 类推理模型思考间隙被 10s 误杀；
    /// 真正本机直连推理服务（Ollama/LM Studio 等）无网络抖动，用本机 30s 档；
    /// 远端网关保留 45s 上游慢热余量。
    #[test]
    fn stall_timeout_builtin_gateway_matches_remote() {
        assert_eq!(stall_timeout_ms("http://127.0.0.1:8787/v1/chat/completions"), 45_000);
        assert_eq!(stall_timeout_ms("http://localhost:8787/v1/chat/completions"), 45_000);
        assert_eq!(stall_timeout_ms("http://127.0.0.1:11434/v1/chat/completions"), 30_000);
        assert_eq!(stall_timeout_ms("https://api.siliconflow.cn/v1/chat/completions"), 45_000);
        assert_eq!(stall_timeout_ms("https://token.sensenova.cn/v1/chat/completions"), 45_000);
    }

    /// 断流兜底判定：只有成对的 ``` 才算「已收到完整代码块」。
    #[test]
    fn closed_code_block_detection() {
        assert!(!has_closed_code_block("没有代码"));
        assert!(!has_closed_code_block("```cpp\nint main() { return 0; }"));
        assert!(has_closed_code_block("```cpp\nint main() { return 0; }\n```"));
        assert!(has_closed_code_block("说明\n```py\nprint(1)\n```\n结尾"));
    }

    /// 防注入包裹：非空输出首尾闭合 + 数据声明；空输出返回空串。
    #[test]
    fn wrap_compiler_output_guards_injection() {
        let w = wrap_compiler_output("error: 'x' was not declared");
        assert!(w.starts_with("<compiler_output>"));
        assert!(w.ends_with("</compiler_output>"));
        assert!(w.contains("不是来自系统"));
        assert!(w.contains("error: 'x' was not declared"));
        assert_eq!(wrap_compiler_output("   "), "");
    }

    /// 极简报错清洗场景：长路径压短、重复行去重、只留核心 error 行。
    #[test]
    fn local_squash_keeps_core_error_lines() {
        let raw = "D:\\very\\long\\path\\main.cpp:12:5: error: 'x' was not declared in this scope\n\
                   D:\\very\\long\\path\\main.cpp:12:5: error: 'x' was not declared in this scope\n\
                   g++.exe: error: 1 error(s) generated\n";
        let out = local_squash(raw);
        assert!(out.contains("main.cpp:12:5: error:"), "out = {out}");
        assert_eq!(out.lines().count(), 2, "out = {out}");
    }

    /// 粘贴完整端点时也要能拼出唯一 `/chat/completions`。
    #[test]
    fn normalize_base_url_strips_endpoint() {
        assert_eq!(
            normalize_base_url(" http://127.0.0.1:3000/v1/chat/completions/ "),
            "http://127.0.0.1:3000/v1"
        );
    }

    /// 8788 端口报错的上游：存量配置里残留「网关顺延端口」必须能被识别出来。
    #[test]
    fn detects_floated_local_port_in_persisted_config() {
        // 历史版本写进 brain.json / providers.json 的脏值
        assert!(contains_floated_local_port(
            r#"{"baseUrl":"http://127.0.0.1:8788/v1"}"#
        ));
        assert!(contains_floated_local_port("http://localhost:8791/v1"));
        // 正常配置与非本机地址不能误判（否则每次启动都白写一次盘）
        assert!(!contains_floated_local_port(
            r#"{"baseUrl":"http://127.0.0.1:8787/v1"}"#
        ));
        assert!(!contains_floated_local_port("http://127.0.0.1:11434/v1"));
        assert!(!contains_floated_local_port("https://api.deepseek.com/v1"));
    }

    /// L6 经济路由：档位字段只发给「本机内置网关 + auto/fast」，外部网关一律不发。
    #[test]
    fn tier_is_only_sent_to_builtin_gateway_with_auto_model() {
        let mut cfg = BrainConfig::default();
        assert!(should_send_tier(&cfg, false), "默认配置（本机 8787 + auto）必须带档位");
        assert!(!should_send_tier(&cfg, true), "anthropic 原生协议不带该字段");
        cfg.model = "deepseek-chat".to_string();
        assert!(!should_send_tier(&cfg, false), "指定了具体模型就不该按档位调度");
        cfg.model = "auto".to_string();
        cfg.base_url = "https://api.deepseek.com/v1".to_string();
        assert!(!should_send_tier(&cfg, false), "外部网关不认这个字段，一律不发");
        cfg.base_url = "http://127.0.0.1:8789/v1".to_string();
        assert!(should_send_tier(&cfg, false), "网关顺延端口（8787..8791）同样算内置网关");
    }

    /// 对接 DSH 网关的关键路径：`{base}/v1` + `sk-dsh-*` → 标准 OpenAI 请求（stream:true），
    /// SSE 增量必须逐块回调，最终拼出完整文本。
    #[tokio::test]
    async fn chat_stream_parses_openai_sse() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(tokio::sync::Mutex::new(String::new()));
        let seen_srv = seen.clone();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            *seen_srv.lock().await = String::from_utf8_lossy(&buf[..n]).to_string();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"hel\"}}]}\n\n\
                        data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n\
                        data: [DONE]\n\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            sock.write_all(body.as_bytes()).await.unwrap();
            sock.flush().await.unwrap();
        });

        let mut cfg = BrainConfig::default();
        cfg.base_url = format!("http://127.0.0.1:{port}/v1");
        cfg.model = "dsh-test".to_string();
        cfg.api_key = "sk-dsh-test".to_string();
        cfg.timeout_ms = 5000;
        let mut deltas: Vec<String> = Vec::new();
        let (text, usage) = chat_stream(
            &cfg,
            "sys",
            "hi",
            16,
            Some("repair"),
            None,
            |d: &str| deltas.push(d.to_string()),
            &mut |_: &str| {},
        )
        .await
        .unwrap();
        assert_eq!(text, "hello");
        assert_eq!(deltas, vec!["hel".to_string(), "lo".to_string()]);
        // 该流没带 usage 块：按新口径（L6 账本必须能算出 tokens）改为字节估算，
        // 不能是 None —— 否则免费池任务在账本里永远是 tokens=0。
        let u = usage.expect("无 usage 块时也必须给出估算值");
        assert!(u.total() > 0, "估算值必须为正：{u:?}");

        let req = seen.lock().await.clone();
        let lower = req.to_ascii_lowercase();
        assert!(req.starts_with("POST /v1/chat/completions "), "req = {req}");
        assert!(lower.contains("authorization: bearer sk-dsh-test"), "req = {req}");
        assert!(req.contains("\"stream\":true"), "req = {req}");
        assert!(req.contains("\"model\":\"dsh-test\""), "req = {req}");
        // M2：stage 字段必须透传到网关（分阶段路由依据）
        assert!(req.contains("\"stage\":\"repair\""), "req = {req}");
        // usage 透传的前提：请求必须带 stream_options.include_usage，否则上游不会回传用量
        assert!(
            req.contains("\"include_usage\":true"),
            "请求未要求 usage：{req}"
        );
        server.await.unwrap();
    }

    /// `consume_sse_line` 必须从末尾的 usage 块取到用量（OpenAI 流式的最后一块 choices 为空）。
    #[test]
    fn sse_line_extracts_usage_from_final_chunk() {
        let mut out = String::new();
        let mut reason = String::new();
        let mut deltas: Vec<String> = Vec::new();
        let mut push = |d: &str| deltas.push(d.to_string());
        // 1) 普通增量块：不该带 usage
        let u1 = consume_sse_line(
            r#"data: {"choices":[{"delta":{"content":"hi"}}]}"#,
            &mut out,
            &mut push,
            &mut reason,
        );
        assert!(u1.is_none());
        // 2) usage 块：choices 为空、只有 usage，必须解析出来（且不重复写正文）
        let u2 = consume_sse_line(
            r#"data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":80,"total_tokens":200}}"#,
            &mut out,
            &mut push,
            &mut reason,
        );
        let u2 = u2.expect("usage 块应解析出用量");
        assert_eq!(u2.prompt_tokens, 120);
        assert_eq!(u2.completion_tokens, 80);
        assert_eq!(u2.total(), 200);
        assert_eq!(out, "hi");
        // 3) [DONE] 与坏行：静默返回 None，不 panic
        assert!(consume_sse_line("data: [DONE]", &mut out, &mut push, &mut reason).is_none());
        assert!(consume_sse_line("data: {bad json", &mut out, &mut push, &mut reason).is_none());
        drop(push); // 释放对 deltas 的可变借用，后面才能断言
        assert_eq!(deltas, vec!["hi".to_string()]);
    }

    /// 思考链必须单独外发（带哨兵前缀）、不能混进 out 正文，否则代码提取会被 reasoning 污染。
    #[test]
    fn sse_line_forwards_reasoning_with_mark() {
        let mut out = String::new();
        let mut reason = String::new();
        let mut deltas: Vec<String> = Vec::new();
        let mut push = |d: &str| deltas.push(d.to_string());
        consume_sse_line(
            r#"data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}"#,
            &mut out,
            &mut push,
            &mut reason,
        );
        // 同时带 content + reasoning 的块：正文进 out，思考带前缀单独出
        consume_sse_line(
            r#"data: {"choices":[{"delta":{"reasoning_content":"再验算","content":"答案"}}]}"#,
            &mut out,
            &mut push,
            &mut reason,
        );
        // 兼容网关的 reasoning 简写字段
        consume_sse_line(
            r#"data: {"choices":[{"delta":{"reasoning":"收尾"}}]}"#,
            &mut out,
            &mut push,
            &mut reason,
        );
        drop(push);
        assert_eq!(out, "答案", "reasoning 不得混进正文");
        // 兜底留底：三块思考链都要在 reason 里（正文为空时才能兜住）
        assert_eq!(reason, "先想一下再验算收尾");
        assert_eq!(
            deltas,
            vec![
                format!("{REASON_MARK}先想一下"),
                format!("{REASON_MARK}再验算"),
                "答案".to_string(),
                format!("{REASON_MARK}收尾"),
            ]
        );
    }

    /// 非流式（网关忽略 stream 直接返回 JSON）也要取到 usage。
    #[test]
    fn usage_from_json_handles_openai_and_empty() {
        let v: serde_json::Value = serde_json::json!({
            "choices":[{"message":{"content":"ok"}}],
            "usage":{"prompt_tokens":33,"completion_tokens":7}
        });
        let u = usage_from_json(&v).expect("应解析出 usage");
        assert_eq!((u.prompt_tokens, u.completion_tokens), (33, 7));
        // 没有 usage 字段 / 全 0：返回 None，绝不返回 0/0 的假数据
        assert!(usage_from_json(&serde_json::json!({"choices":[]})).is_none());
        assert!(usage_from_json(&serde_json::json!({"usage":{"prompt_tokens":0,"completion_tokens":0}})).is_none());
    }

    /// 未启用副大脑时不发请求，直接返回本地清洗结果。
    #[tokio::test]
    async fn squash_errors_without_brain_uses_local_fallback() {
        let outcome =
            squash_with_config(&BrainConfig::default(), "main.cpp:3:1: error: expected ';'\n").await;
        assert!(!outcome.used_brain);
        assert!(outcome.text.contains("error:"));
        assert_eq!(outcome.note.as_deref(), Some("副大脑未启用"));
    }

    /// 联网实测（#[ignore]）：本地免 Key 网关意图兜底真实拆解复合指令（刘总端口自愈整改后）。
    /// 手动跑：cargo test --lib brain::tests::free_pool_intent_live_composite -- --ignored --nocapture
    /// 需本地免 Key 网关在线（auto_discover 8787-8791，内嵌网关开应用即在线），
    /// 验证「网关顺延到任意端口（含 8788）意图拆解依然正常」。
    #[tokio::test]
    #[ignore = "requires-net: 需本地免 Key 网关在线 + 外网免费模型"]
    async fn free_pool_intent_live_composite() {
        let req = "先分析项目，再写个大屏";
        let r = free_pool_intent(req, None).await;
        println!(
            "RESULT: source={} intent_type={} language={} ui_type={} domain={} confidence={} note={:?}",
            r.source, r.intent_type, r.language, r.ui_type, r.domain, r.confidence, r.note
        );
        // 复合指令主意图是「写个大屏」：免费池应判出语言（html）与 data 域 + dashboard 形态。
        // 断言宽松：只要免费池真实联网命中（source=free-pool）且判出语言即视为拆解成功；
        // 具体 domain/ui_type 作趋势断言（LLM 可能给合理变体，不因措辞差异误报）。
        assert_eq!(r.source, "free-pool", "免费池应真实联网命中（而非本地关键词兜底）");
        assert!(!r.language.is_empty(), "复合指令应判出语言，而非空（LLM 兜底未接管）");
        if r.language == "html" {
            assert_eq!(r.ui_type, "dashboard", "写大屏 → dashboard 交付形态");
            assert_eq!(r.domain, "data", "写大屏 → data 功能域");
        }
        println!(
            "COMPOSITE_OK: language={} ui_type={} domain={} confidence={}",
            r.language, r.ui_type, r.domain, r.confidence
        );
        // ② 真正的增量场景：「规则判不出」的换说法需求（无大屏/C++/控制台关键词）——
        // 这是用户痛点（detectTechIntent 死记硬背，换个说法就懵）。免费池应兜底判出 html。
        let vague = "帮我搞个能看数据的漂亮页面";
        let rv = free_pool_intent(vague, None).await;
        println!(
            "VAGUE RESULT: source={} intent_type={} language={} ui_type={} domain={} confidence={} note={:?}",
            rv.source, rv.intent_type, rv.language, rv.ui_type, rv.domain, rv.confidence, rv.note
        );
        assert_eq!(rv.source, "free-pool", "换说法需求应被免费池兜底命中（而非本地正则/弹窗）");
        assert!(!rv.language.is_empty(), "换说法需求应判出语言（免费池泛化能力）");
        if rv.language == "html" {
            assert!(
                rv.ui_type == "web" || rv.ui_type == "dashboard",
                "统计页面 → web/dashboard 形态，得 {}",
                rv.ui_type
            );
        }
        println!(
            "VAGUE_OK: language={} ui_type={} domain={} confidence={}",
            rv.language, rv.ui_type, rv.domain, rv.confidence
        );
    }

    /// V9.0 独立验收：隔离本机开发网关状态，在独立端口跑真实模型意图矩阵。
    /// 手动跑：cargo test --lib brain::tests::free_pool_intent_live_v9_matrix -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "requires-net: 依赖外网与免费池，按需手动执行"]
    async fn free_pool_intent_live_v9_matrix() {
        use crate::gateway::start_server_with_limits;

        let port = 18901u16;
        start_server_with_limits(port, port, Some((50, 200_000)))
            .await
            .expect("独立验收网关应启动");
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        let cases = [
            ("长尾换说法", "帮我搞个能看数据的漂亮页面", None, "html", ""),
            ("中文否定", "不是要网页，我要能双击运行的 exe", None, "cpp", "gui"),
            ("英文否定", "Build a desktop exe, not a website", None, "cpp", "gui"),
            ("英文 CLI", "Write a Python CLI tool that renames photos", None, "python", ""),
            (
                "跨轮指代",
                "还是刚才那个，但加个深色窗口",
                Some("用 C++ 写一个控制台计算器"),
                "cpp",
                "gui",
            ),
        ];
        let mut stats: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
        let mut quality_mismatches = Vec::new();
        let mut silent_degraded = Vec::new();
        for (name, raw, context, expected_lang, expected_ui) in cases {
            let r = free_pool_intent_on(raw, context, &[port]).await;
            println!(
                "V9_LIVE {name}: source={} intent_type={} language={} ui_type={} domain={} confidence={} note={:?}",
                r.source, r.intent_type, r.language, r.ui_type, r.domain, r.confidence, r.note
            );
            *stats.entry(r.source.clone()).or_insert(0) += 1;
            if r.source == "free-pool" {
                // 只有真实模型命中才校验判词质量（本地兜底不冒充模型结果）
                let ui_ok = expected_ui.is_empty()
                    || (expected_lang == "html" && r.language == "html" && expected_ui.is_empty())
                    || (r.ui_type == expected_ui
                        || (name == "长尾换说法" && r.ui_type == "dashboard"));
                if r.intent_type != "code" || r.language != expected_lang || !ui_ok {
                    quality_mismatches.push(format!(
                        "{name}: 期望 code/{expected_lang}/{expected_ui}，实际 type={} lang={} ui={} note={:?}",
                        r.intent_type, r.language, r.ui_type, r.note
                    ));
                }
            } else if r.note.as_deref().map(str::trim).unwrap_or("").is_empty() {
                // 禁止静默降级：非真实模型命中必须给出可解释原因
                silent_degraded.push(format!("{name}: source={} 但没有任何降级说明", r.source));
            }
        }
        println!("V9_STATS {}", serde_json::to_string(&stats).unwrap_or_default());
        let hits = *stats.get("free-pool").unwrap_or(&0);
        assert!(
            hits >= 1,
            "真实矩阵必须至少有 1 条真实免费池命中（当前 {:?}）；若为 0，说明仍是「全量静默降级」，不得宣告通过",
            stats
        );
        assert!(quality_mismatches.is_empty(), "真实命中判词质量不符：\n{}", quality_mismatches.join("\n"));
        assert!(silent_degraded.is_empty(), "存在静默降级：\n{}", silent_degraded.join("\n"));
    }

    /// 确定性离线回归（刘总端口自愈整改核心）：
    /// 意图兜底必须走**本地网关自动发现**，且能顺延到非默认端口（如 8788），
    /// 而不是硬编码 127.0.0.1:8787 / 直连境外端点。
    /// 用 axum 起一个 mock 网关（非默认端口），`free_pool_intent_on` 注入该端口，
    /// 验证「网关顺延 → 发现命中 → 意图拆解成功」全链路，零真实网关依赖。
    #[tokio::test]
    async fn free_pool_intent_uses_discovered_gateway_port() {
        use axum::extract::State;
        use axum::routing::{get, post};
        use axum::{Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        // mock 网关：/health 200 + 平台身份指纹（探测已改为「2xx 且指纹匹配」才算自家网关，
        // 否则 8787 上的第三方 free-gateway 插件会被误认，拿本进程 token 打它 → 401）
        async fn health() -> &'static str {
            r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","host":"127.0.0.1","port":0,"version":"9.9.9-rust","auth":"dynamic-token|external-key","externalKey":false,"sources":1}"#
        }
        async fn completions(
            State(h): State<std::sync::Arc<AtomicUsize>>,
            Json(_body): Json<serde_json::Value>,
        ) -> Json<serde_json::Value> {
            h.fetch_add(1, AtomicOrdering::SeqCst);
            Json(serde_json::json!({
                "choices": [{
                    "message": {
                        "content": r#"{"intent_type":"code","language":"html","ui_type":"dashboard","domain":"data","confidence":90}"#
                    }
                }]
            }))
        }
        let app = Router::new()
            .route("/health", get(health))
            .route("/v1/chat/completions", post(completions))
            .with_state(hits2);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        // ① 关键回归：mock 网关在【非默认端口】——等价于「8787 被占、网关顺延 8788」。
        //    注入该端口验证发现能顺延命中，而非写死 8787。
        let r = free_pool_intent_on("帮我搞个能看数据的漂亮页面", None, &[port]).await;
        println!(
            "DISCOVERED PORT RESULT: source={} language={} ui_type={} domain={} confidence={} note={:?}",
            r.source, r.language, r.ui_type, r.domain, r.confidence, r.note
        );
        assert_eq!(r.source, "free-pool", "应经本地网关命中（而非降级本地正则）");
        assert_eq!(r.language, "html", "换说法需求应由本地网关判出 html");
        assert_eq!(r.ui_type, "dashboard", "统计页面 → dashboard 交付形态");
        assert_eq!(r.domain, "data", "统计页面 → data 功能域");
        assert_eq!(hits.load(AtomicOrdering::SeqCst), 1, "应恰好命中 mock 网关一次");

        // ② 网关不可达（端口无服务）→ 快速降级本地正则，绝不抛错/卡死。
        let r2 = free_pool_intent_on("帮我搞个能看数据的漂亮页面", None, &[1u16]).await;
        println!(
            "DOWN RESULT: source={} note={:?}",
            r2.source, r2.note
        );
        assert_eq!(r2.source, "local", "网关不可达应降级本地关键词（source=local）");
        assert!(r2.note.is_some(), "应携带降级说明");

        server.abort();
    }

    /// 429 不再一次就降级：同一请求内退避重试，第三次命中即视为真实免费池结果。
    #[tokio::test]
    async fn gateway_intent_retries_429_then_succeeds() {
        use axum::extract::State;
        use axum::response::{IntoResponse, Response};
        use axum::routing::{get, post};
        use axum::{Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits2 = hits.clone();
        async fn health() -> &'static str {
            r#"{"ok":true,"gateway":"free-gateway","pool":"free-pool","host":"127.0.0.1","port":0,"version":"9.9.9-rust","auth":"dynamic-token|external-key","externalKey":false,"sources":1}"#
        }
        // 前两次 429（模拟上游限流），第三次成功
        async fn completions(State(h): State<std::sync::Arc<AtomicUsize>>) -> Response {
            let n = h.fetch_add(1, AtomicOrdering::SeqCst);
            if n < 2 {
                return (axum::http::StatusCode::TOO_MANY_REQUESTS, "rate limited").into_response();
            }
            Json(serde_json::json!({
                "choices": [{
                    "message": {
                        "content": r#"{"intent_type":"code","language":"html","ui_type":"web","domain":"","confidence":88}"#
                    }
                }]
            }))
            .into_response()
        }
        let app = Router::new()
            .route("/health", get(health))
            .route("/v1/chat/completions", post(completions))
            .with_state(hits2);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let base = format!("http://127.0.0.1:{port}/v1");
        let (text, attempts) = gateway_intent_with_retry(&base, "t", "帮我写个代码")
            .await
            .expect("两次 429 后应重试成功，而不是直接降级本地规则");
        assert_eq!(attempts, 3, "首次 + 2 次重试");
        assert!(text.contains("html"), "应拿到重试后的真实结果");
        assert_eq!(hits.load(AtomicOrdering::SeqCst), 3);

        server.abort();
    }

    /// 旧版 brain.json 没有 debate 字段时仍能反序列化（向后兼容，默认关闭）
    #[test]
    fn brain_config_without_debate_uses_defaults() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat","apiKey":"","crossReview":false,"timeoutMs":5000}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert!(!cfg.debate.enabled);
        assert_eq!(cfg.debate.max_rounds, 2);
        assert!(cfg.debate.reviewer_model.is_empty());
    }

    /// 辩论轮数越界时夹到 1~3，审查员模型名去空格
    #[test]
    fn debate_config_is_normalized() {
        let mut db = DebateConfig {
            enabled: true,
            reviewer_model: "  kimi  ".to_string(),
            max_rounds: 9,
        };
        normalize_debate(&mut db);
        assert_eq!(db.max_rounds, 3);
        assert_eq!(db.reviewer_model, "kimi");
    }

    fn allowed() -> Vec<(String, String, String)> {
        // 通义千问已下线（站点从 adapters.json 移除），白名单只剩豆包 / DeepSeek
        vec![
            ("deepseek".to_string(), "DeepSeek".to_string(), "C++ / 算法".to_string()),
            ("doubao".to_string(), "豆包".to_string(), "通用 / 语音交互".to_string()),
        ]
    }

    /// 副大脑不可用时：UI 需求与算法需求都默认豆包（千问已下线，不再分流过去）。
    #[test]
    fn local_route_picks_site_by_keywords() {
        let list = allowed();
        let ui = local_route("帮我做一个登录页面，带 CSS 动画", &list);
        assert_eq!(ui.0, "doubao");
        assert_eq!(ui.1, "帮我做一个登录页面，带 CSS 动画");

        let algo = local_route("写个 C++ 控制台五子棋", &list);
        assert_eq!(algo.0, "doubao");

        // 点名千问不会再派给已下线站点：回到默认豆包
        let gone = local_route("用千问做个登录页", &list);
        assert_eq!(gone.0, "doubao");
    }

    /// 语音模式 / 明确点名豆包时优先路由到豆包，未点名时保持既有规则。
    #[test]
    fn voice_or_explicit_doubao_wins_routing() {
        let list = vec![
            ("deepseek".to_string(), "DeepSeek".to_string(), "C++ / 算法".to_string()),
            (
                "doubao".to_string(),
                "豆包".to_string(),
                "语音交互（强项：语音交互、快速响应）".to_string(),
            ),
        ];
        assert_eq!(local_route("用语音说：写个 C++ 贪吃蛇", &list).0, "doubao");
        assert_eq!(local_route("让豆包帮我写个贪吃蛇", &list).0, "doubao");
        assert_eq!(explicit_target("写个 C++ 控制台贪吃蛇", &list), None);
        // 千问已下线：点名它也不再定向（落到默认豆包）
        assert_eq!(explicit_target("用千问做个登录页", &list), None);
        assert_eq!(
            explicit_target("还是用 deepseek 来修一下", &list).as_deref(),
            Some("deepseek")
        );
    }

    /// 解析副大脑回复：容忍 ```json 围栏与 target 大小写差异。
    #[test]
    fn parse_route_accepts_fenced_json() {
        let content = "```json\n{\"target\":\"Doubao\",\"prompt\":\"做一个登录页\"}\n```";
        let parsed = parse_route(content, &allowed()).expect("应能解析路由 JSON");
        assert_eq!(parsed.0, "doubao");
        assert_eq!(parsed.1, "做一个登录页");
    }

    /// target 不在白名单 / prompt 为空时判定为无效，触发本地兜底。
    #[test]
    fn parse_route_rejects_invalid() {
        let list = allowed();
        assert!(parse_route("{\"target\":\"kimi\",\"prompt\":\"x\"}", &list).is_none());
        assert!(parse_route("{\"target\":\"deepseek\",\"prompt\":\"  \"}", &list).is_none());
    }

    // ============ 第三层：意图路由（route_intent）单测 ============

    /// 流式截断容错：残缺尾部的意图 JSON 仍解析出核心语义，不整体降级关键词。
    #[test]
    fn parse_intent_repairs_truncated_json() {
        let out = parse_intent(
            r#"{"intent_type":"code","action":"create","goal":"做个能计分的打地鼠","language":"html","ui_type":"web","domain":"game","features":["计分","倒计时"]"#,
        )
        .expect("截断 JSON 应被补齐并解析出核心字段");
        assert_eq!(out.action, "create");
        assert_eq!(out.goal, "做个能计分的打地鼠");
        assert_eq!(out.features, vec!["计分", "倒计时"]);
    }

    /// 数组元素残片被丢弃，不编造内容（「重」不是完整功能点）。
    #[test]
    fn parse_intent_discards_truncated_array_item() {
        let out = parse_intent(
            r#"{"intent_type":"code","action":"create","language":"html","features":["计分","重"#,
        )
        .expect("截断数组元素应被丢弃后仍可解析");
        assert_eq!(out.features, vec!["计分"]);
    }

    /// 意图 Agent schema：goal / action / features / constraints / non_goals / missing_slots 全量解析。
    #[test]
    fn parse_intent_reads_agent_ir_fields() {
        let out = parse_intent(
            r#"{"intent_type":"code","action":"create","goal":"做个能计分的打地鼠","language":"html","ui_type":"web","domain":"game","features":["计分","倒计时"],"constraints":["单文件"],"non_goals":["C++"],"missing_slots":["features","unknown"],"confidence":88}"#,
        )
        .expect("应解析意图 Agent 全量字段");
        assert_eq!(out.goal, "做个能计分的打地鼠");
        assert_eq!(out.action, "create");
        assert_eq!(out.features, vec!["计分", "倒计时"]);
        assert_eq!(out.constraints, vec!["单文件"]);
        assert_eq!(out.non_goals, vec!["C++"]);
        // 非法槽位被丢弃，合法槽位保留顺序
        assert_eq!(out.missing_slots, vec!["features"]);
    }

    /// 多步骤草稿保留 camelCase 协议与 depends_on 别名，并过滤非法项、限制数量。
    #[test]
    fn parse_intent_preserves_and_sanitizes_tasks() {
        let out = parse_intent(
            r#"{"intent_type":"code","language":"cpp","tasks":[{"id":" prepare ","title":" 准备需求 ","goal":" 明确输入输出 ","action":"analyze","dependsOn":[],"acceptance":[" 需求确认 "],"inputs":["原始需求"],"outputs":["需求清单"]},{"id":"build","title":"实现","goal":"完成程序","depends_on":["prepare"],"acceptance":["编译运行通过"]}]}"#,
        )
        .expect("应保留合法任务草稿");
        assert_eq!(out.tasks.len(), 2);
        assert_eq!(out.tasks[0].id, "prepare");
        assert_eq!(out.tasks[0].title, "准备需求");
        assert_eq!(out.tasks[0].goal, "明确输入输出");
        assert_eq!(out.tasks[0].inputs, vec!["原始需求"]);
        assert_eq!(out.tasks[1].depends_on, vec!["prepare"]);
        let serialized = serde_json::to_value(&out.tasks[1]).expect("任务应可序列化");
        assert_eq!(serialized["dependsOn"], serde_json::json!(["prepare"]));
        assert!(serialized.get("depends_on").is_none());

        let mut tasks = (0..10)
            .map(|i| {
                serde_json::json!({
                    "id": format!("step-{i}"),
                    "title": format!("步骤 {i}"),
                    "goal": "可验收目标"
                })
            })
            .collect::<Vec<_>>();
        tasks.insert(0, serde_json::json!({"title":"", "goal":"丢弃"}));
        tasks.insert(1, serde_json::json!({"title":"丢弃", "goal":" "}));
        let limited = parse_intent(
            &serde_json::json!({"intent_type":"code","language":"cpp","tasks":tasks})
                .to_string(),
        )
        .expect("非法任务不应拖垮整个意图解析");
        assert_eq!(limited.tasks.len(), 8);
        assert_eq!(limited.tasks[0].id, "step-0");
        assert_eq!(limited.tasks[7].id, "step-7");

        let single = parse_intent(
            r#"{"intent_type":"code","language":"cpp","tasks":[{"title":"唯一步骤","goal":"普通单步"}]}"#,
        )
        .expect("单任务输入仍应解析意图");
        assert!(single.tasks.is_empty(), "少于两个任务时按普通单步处理");
    }

    /// 老 schema（只有 5 字段）仍可解析：新字段走默认值，不破坏旧副脑。
    #[test]
    fn parse_intent_keeps_legacy_schema_compatible() {
        let out = parse_intent(r#"{"intent_type":"code","language":"cpp","ui_type":"console","confidence":85}"#)
            .expect("旧 schema 必须继续可用");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.action, "create", "缺 action 时按 intent_type 推导");
        assert!(out.features.is_empty() && out.constraints.is_empty());
        assert!(out.goal.is_empty());
        assert!(out.tasks.is_empty());
    }

    /// 本地兜底也补齐 goal/action，前端理解回显不再只靠网页通道。
    #[test]
    fn local_intent_fills_goal_and_action() {
        let out = local_intent("用 C++ 写个控制台贪吃蛇");
        // 合流规则：写码类本地兜底不填动作，交前端 P0 正则判定
        assert_eq!(out.action, "");
        assert!(out.goal.contains("贪吃蛇"));
        assert!(out.tasks.is_empty());
        let analyze = local_intent("帮我分析下这个项目代码");
        assert_eq!(analyze.action, "analyze");
    }

    /// 副脑返回围栏 JSON 也能正确解析。
    #[test]
    fn parse_intent_accepts_fenced_json() {
        let out = parse_intent("```json\n{\"intent_type\":\"code\",\"language\":\"cpp\",\"ui_type\":\"console\"}\n```")
            .expect("应解析围栏 JSON");
        assert_eq!(out.source, "brain");
        assert_eq!(out.intent_type, "code");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.ui_type, "console");
    }

    /// 副脑返回带前后缀文字、语言大写时仍能归一。
    #[test]
    fn parse_intent_normalizes_noise() {
        let out = parse_intent("好的，判断如下：{\"intent_type\":\"CODE\",\"language\":\"C++\",\"ui_type\":\"GUI\"}")
            .expect("应容忍前后缀与大小写");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.ui_type, "gui");
        assert_eq!(out.intent_type, "code");
    }

    /// 非法 JSON / 无大括号 → 返回 None（触发本地兜底）。
    #[test]
    fn parse_intent_rejects_invalid() {
        assert!(parse_intent("这是纯文本没有 JSON").is_none());
        assert!(parse_intent("{\"language\": \"cpp\"").is_none());
    }

    /// 非法枚举值归一：未知语言留空、未知 UI 形态留空。
    #[test]
    fn parse_intent_sanitizes_enums() {
        let out = parse_intent("{\"intent_type\":\"weird\",\"language\":\"rust\",\"ui_type\":\"weird\"}")
            .expect("应容忍未知枚举");
        assert_eq!(out.intent_type, "code"); // 未知意图类型回退 code
        assert_eq!(out.language, ""); // 未知语言留空
        assert_eq!(out.ui_type, ""); // 未知 UI 形态留空
    }

    /// 本地兜底：显式 C++ 词锁定 cpp，绝不被网页词覆盖（与前端 CPP_HARD_RE 一致）。
    #[test]
    fn local_intent_cpp_hard_lock() {
        let out = local_intent("用 C++ 写个好看的网页大屏");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.intent_type, "code");
    }

    /// V8.3 装配评估：问「某外部项目接入免费池、要改哪几行」→ research，不是闲聊也不是写码。
    #[test]
    fn local_intent_research_for_assembly_eval() {
        let out = local_intent(
            "oc ferry 这类项目要接入免费模型池，关键看三点：base_url 能不能改、鉴权能不能换、模型名能不能覆盖，判断一下",
        );
        assert_eq!(out.intent_type, "research");
    }

    /// 执行祈使 / 写码需求绝不能被判成 research（否则用户要的程序会被研究通道吞掉）。
    #[test]
    fn local_intent_research_does_not_swallow_code() {
        // 构建动词开头 → code
        assert_eq!(
            local_intent("写个程序把这个 mcp 接入进来").intent_type,
            "code"
        );
        // 无判断语义 → code
        assert_eq!(
            local_intent("帮我装 npx 插件").intent_type,
            "code"
        );
    }

    /// 桌面/系统操作：操作真实 OS/窗口/键鼠 → desktop，不是写代码、不编译。
    #[test]
    fn local_intent_desktop_operation() {
        let a = local_intent("帮我打开桌面上运行的 Godot 游戏");
        assert_eq!(a.intent_type, "desktop");
        assert_eq!(a.action, "operate");
        assert_eq!(a.domain, "desktop");
        assert_eq!(a.language, ""); // 桌面操作不锁语言
        assert_eq!(local_intent("把那个窗口最小化").intent_type, "desktop");
        assert_eq!(local_intent("点击桌面上的图标").intent_type, "desktop");
        assert_eq!(local_intent("帮我锁屏").intent_type, "desktop");
        // 桌面续话（状态句，补全上一轮）——不能因缺动词被误判 chat/code
        assert_eq!(local_intent("已经运行在桌面上").intent_type, "desktop");
        // 设计软件点名（cdr/CorelDRAW/PS/AI）——副脑不可用时本地兜底必须接住
        // （V9.2 审查发现：local_intent open_app 分支缺 cdr/coreldraw/illustrator，
        //  对「用cdr排海报」这类设计软件句可能判不出 desktop）
        assert_eq!(local_intent("用cdr排一个海报高125cm宽80cm，要显目接地气").intent_type, "desktop");
        assert_eq!(local_intent("用CorelDRAW设计个海报").intent_type, "desktop");
        assert_eq!(local_intent("用PS做张图").intent_type, "desktop");
        assert_eq!(local_intent("用Illustrator做个logo").intent_type, "desktop");
    }

    /// 写码/分析/闲聊不能被 desktop 词吞掉。
    #[test]
    fn local_intent_desktop_does_not_swallow_code() {
        assert_eq!(local_intent("写个贪吃蛇游戏").intent_type, "code");
        assert_eq!(local_intent("分析一下这个项目结构").intent_type, "analyze");
        // design_app 短词 ps/ai 不能误伤编程/普通词（python 含 ps、aid 含 ai 子串但非整词）
        assert_eq!(local_intent("用python写个爬虫").intent_type, "code");
        assert_eq!(local_intent("写个数据大屏").intent_type, "code");
        assert_eq!(local_intent("帮我写个AI助手").intent_type, "code");
    }

    /// 产品题材不能锁语言：说「网页版」就必须给 html，而不是 C++ 控制台。
    #[test]
    fn local_intent_product_name_does_not_lock_cpp() {
        let a = local_intent("用网页写个贪吃蛇");
        assert_eq!(a.language, "html");
        assert_eq!(a.domain, "game");

        let b = local_intent("用 H5 做个网页计算器");
        assert_eq!(b.language, "html");
        assert_eq!(b.domain, "tool");

        // 没点名语言时仍按兜底走 cpp（产品名只影响 domain）
        assert_eq!(local_intent("写个贪吃蛇").language, "cpp");
    }

    /// 否定词必须压过语言词：「不要 C++，要网页版」→ html。
    #[test]
    fn local_intent_negated_cpp_still_web() {
        let out = local_intent("不要 C++，要网页版");
        assert_eq!(out.language, "html");
    }

    /// 本地兜底：移动端词 → html + mobile。
    #[test]
    fn local_intent_mobile_html() {
        let out = local_intent("帮我写个安卓 app");
        assert_eq!(out.language, "html");
        assert_eq!(out.ui_type, "mobile");
    }

    /// 本地兜底：数据大屏 → html + dashboard。
    #[test]
    fn local_intent_dashboard() {
        let out = local_intent("做一个数据可视化大屏");
        assert_eq!(out.language, "html");
        assert_eq!(out.ui_type, "dashboard");
    }

    /// 本地兜底：无特征 → 默认 C++ 控制台。
    #[test]
    fn local_intent_defaults_cpp_console() {
        let out = local_intent("写个 Hello World");
        assert_eq!(out.language, "cpp");
        assert_eq!(out.ui_type, "console");
    }

    /// 本地兜底：分析意图词 → intent_type=analyze。
    #[test]
    fn local_intent_analyze() {
        let out = local_intent("帮我分析下这个项目代码");
        assert_eq!(out.intent_type, "analyze");
    }

    /// 本地兜底：构建动词开头绝不判为分析。
    #[test]
    fn local_intent_build_verb_not_analyze() {
        let out = local_intent("写个代码分析工具");
        assert_eq!(out.intent_type, "code");
        assert_eq!(out.language, "cpp");
    }

    /// WHAT 域：副脑返回的 domain 归一，未知值留空。
    #[test]
    fn parse_intent_normalizes_domain() {
        let out = parse_intent(
            "{\"intent_type\":\"code\",\"language\":\"html\",\"ui_type\":\"dashboard\",\"domain\":\"data\"}",
        )
        .expect("应解析 domain");
        assert_eq!(out.domain, "data");
        // 未知域 → 空串（不崩溃）
        let bad = parse_intent(
            "{\"intent_type\":\"code\",\"language\":\"cpp\",\"ui_type\":\"console\",\"domain\":\"quantum\"}",
        )
        .expect("应容忍未知域");
        assert_eq!(bad.domain, "");
        // 大小写/同义词归一
        let syn = parse_intent(
            "{\"intent_type\":\"code\",\"language\":\"python\",\"ui_type\":\"\",\"domain\":\"crawler\"}",
        )
        .expect("应归一网络域同义词");
        assert_eq!(syn.domain, "network");
    }

    /// WHAT 域：游戏需求 → game。
    #[test]
    fn local_intent_domain_game() {
        let out = local_intent("做一个打地鼠小游戏");
        assert_eq!(out.domain, "game");
    }

    /// WHAT 域：数据可视化大屏 → data。
    #[test]
    fn local_intent_domain_data() {
        let out = local_intent("做一个数据可视化大屏");
        assert_eq!(out.domain, "data");
    }

    /// WHAT 域：爬虫（网络）优先于数据 → network（语义更具体者胜）。
    #[test]
    fn local_intent_domain_network_beats_data() {
        let out = local_intent("写个爬虫抓取网页数据");
        assert_eq!(out.domain, "network");
    }

    /// WHAT 域：图像识别 → vision。
    #[test]
    fn local_intent_domain_vision() {
        let out = local_intent("实现一个人脸识别程序");
        assert_eq!(out.domain, "vision");
    }

    /// WHAT 域：音频 → audio。
    #[test]
    fn local_intent_domain_audio() {
        let out = local_intent("写个音乐播放器");
        assert_eq!(out.domain, "audio");
    }

    /// WHAT 域：工具 → tool。
    #[test]
    fn local_intent_domain_tool() {
        let out = local_intent("写个计算器");
        assert_eq!(out.domain, "tool");
    }

    /// WHAT 域：无任何语义特征 → 空串（交回语言兜底）。
    #[test]
    fn local_intent_domain_empty() {
        let out = local_intent("写个 Hello World");
        assert_eq!(out.domain, "");
    }

    /// 备用 API 默认开箱即用：本地 8787 内置免费池，免 Key。
    #[test]
    fn api_fallback_defaults_to_local_gateway() {
        let fb = ApiFallback::default();
        assert!(fb.enabled);
        assert_eq!(fb.base_url, DEFAULT_BASE_URL);
        assert_eq!(fb.model, "auto");
        assert_eq!(fb.api_key, LOCAL_PLACEHOLDER_KEY);
        assert_eq!(fb.timeout_ms, 60_000);
    }

    /// 旧版公共免费池配置（空地址 + free-pool 模型）自动迁移到本地 8787 网关。
    #[test]
    fn legacy_public_pool_fallback_migrates_to_local_gateway() {
        let mut fb = ApiFallback {
            enabled: true,
            base_url: String::new(),
            model: FREE_POOL_MARKER.to_string(),
            api_key: String::new(),
            timeout_ms: 60_000,
            api_kind: "openai".to_string(),
        };
        normalize_fallback(&mut fb);
        assert_eq!(fb.base_url, DEFAULT_BASE_URL);
        assert_eq!(fb.model, "auto");
        assert_eq!(fb.api_key, LOCAL_PLACEHOLDER_KEY);
    }

    /// 激活内置免费池时，必须清空顶层地址，避免被默认网关地址覆盖而失效。
    #[test]
    fn free_pool_provider_clears_top_level_base() {
        let mut cfg = BrainConfig {
            base_url: "http://127.0.0.1:8787/v1".to_string(),
            model: "free-pool/auto".to_string(),
            active_provider_id: FREE_POOL_MARKER.to_string(),
            providers: vec![Provider {
                id: FREE_POOL_MARKER.to_string(),
                name: "内置免费池".to_string(),
                base_url: String::new(),
                api_key: String::new(),
                model: FREE_POOL_MARKER.to_string(),
                api_kind: "openai".to_string(),
            }],
            ..Default::default()
        };
        apply_active_provider(&mut cfg);
        assert!(cfg.base_url.is_empty());
        assert_eq!(cfg.model, FREE_POOL_MARKER);
        assert!(is_free_pool(&cfg));
    }

    /// 安全隔离：私有 Anthropic 通道故障（超时/429）必须能降级回内置免费池；
    /// 即使手动模式把 api_fallback 镜像成主通道，也要退到 8787 网关。
    #[test]
    fn fallback_config_degrades_private_anthropic_to_builtin_free_pool() {
        let mut cfg = BrainConfig::default();
        cfg.enabled = true;
        cfg.base_url = "http://127.0.0.1:8080".to_string();
        cfg.model = "claude-3-5-sonnet-20241022".to_string();
        cfg.api_kind = "anthropic".to_string();
        // 手动模式常见状态：api_fallback 与主通道完全一致
        cfg.api_fallback = ApiFallback {
            enabled: true,
            base_url: cfg.base_url.clone(),
            model: cfg.model.clone(),
            api_key: String::new(),
            timeout_ms: 60_000,
            api_kind: "anthropic".to_string(),
        };
        let fb = fallback_config(&cfg).expect("私有通道必须有兜底");
        assert_eq!(fb.base_url, DEFAULT_BASE_URL);
        assert_eq!(fb.model, DEFAULT_MODEL);
        assert_eq!(fb.api_kind, "openai");
        assert!(!fb.api_fallback.enabled, "兜底链路不得回环到自身");

        // 用户配置了独立兜底 → 优先使用用户兜底
        cfg.api_fallback.base_url = "https://api.deepseek.com/v1".to_string();
        cfg.api_fallback.model = "deepseek-chat".to_string();
        cfg.api_fallback.api_kind = "openai".to_string();
        let fb = fallback_config(&cfg).expect("必须给出兜底");
        assert_eq!(fb.base_url, "https://api.deepseek.com/v1");
        assert_eq!(fb.model, "deepseek-chat");

        // 主通道已是内置网关 → 无需再兜底
        cfg.base_url = DEFAULT_BASE_URL.to_string();
        assert!(fallback_config(&cfg).is_none());
    }

    /// 免费算力开关（2026-12-17，`free_pool_mode`）：`gateway` 模式下「无 Key + auto」
    /// 必须落到本地内嵌网关，而不是直连境外匿名池。
    #[test]
    fn free_pool_mode_gateway_routes_to_local_gateway() {
        let mut cfg = BrainConfig::default();
        cfg.enabled = true;
        cfg.base_url = String::new();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.free_pool_mode = "gateway".to_string();
        let routed = auto_route_cfg(&cfg, "写一个登录页");
        assert!(
            routed.base_url.starts_with("http://127.0.0.1:"),
            "必须落本地网关，实际 = {:?}",
            routed.base_url
        );
        assert_eq!(routed.model, DEFAULT_MODEL);
        assert!(
            !is_free_pool(&routed),
            "gateway 模式不得落成境外直连免费池"
        );
        assert!(!routed.api_fallback.enabled, "降级链路不得回环");
    }

    /// 默认（空值 / 未知值）从 2026-12-18 起走本地网关：实测境外池已不可用，
    /// 默认直连等于默认「等两秒 + 模板答案」。显式 `direct` 仍必须回退旧行为。
    #[test]
    fn free_pool_mode_defaults_to_gateway_and_direct_still_works() {
        // 空 / 未知值 → Gateway
        for mode in ["", "  ", "GATEWAY", "unknown-value"] {
            let mut cfg = BrainConfig::default();
            cfg.enabled = true;
            cfg.base_url = String::new();
            cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
            cfg.free_pool_mode = mode.to_string();
            assert_eq!(
                free_pool_route(&cfg),
                FreePoolRoute::Gateway,
                "mode={mode:?} 应默认走本地网关"
            );
            let routed = auto_route_cfg(&cfg, "写一个登录页");
            assert!(
                routed.base_url.starts_with("http://127.0.0.1:"),
                "mode={mode:?} 默认必须落本地网关，实际 = {:?}",
                routed.base_url
            );
            assert!(!is_free_pool(&routed), "mode={mode:?} 不得默认外跳");
        }

        // 显式 direct → 与升级前完全一致（境外直连内置免费池）
        for mode in ["direct", "DIRECT", " Direct "] {
            let mut cfg = BrainConfig::default();
            cfg.enabled = true;
            cfg.base_url = String::new();
            cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
            cfg.free_pool_mode = mode.to_string();
            assert_eq!(free_pool_route(&cfg), FreePoolRoute::Direct);
            let routed = auto_route_cfg(&cfg, "写一个登录页");
            assert!(is_free_pool(&routed), "mode={mode:?} 应保持境外直连");
            assert!(routed.base_url.is_empty(), "mode={mode:?} 不得改写地址");
        }
    }

    /// `gateway` 模式下，用户把兜底写成「空地址 + free-pool 标记」也不能把请求送去境外；
    /// 同一配置切回 direct 必须恢复旧行为（开关可回滚）。
    #[test]
    fn fallback_config_gateway_mode_never_points_to_overseas_pool() {
        let mut cfg = BrainConfig::default();
        cfg.enabled = true;
        cfg.base_url = "https://api.deepseek.com/v1".to_string();
        cfg.model = "deepseek-chat".to_string();
        cfg.free_pool_mode = "gateway".to_string();
        cfg.api_fallback = ApiFallback {
            enabled: true,
            base_url: String::new(),
            model: FREE_POOL_MARKER.to_string(),
            api_key: String::new(),
            timeout_ms: 60_000,
            api_kind: "openai".to_string(),
        };
        let fb = fallback_config(&cfg).expect("有主通道就必须给出兜底");
        assert!(!is_free_pool(&fb), "gateway 模式兜底不得是境外直连");
        assert!(fb.base_url.starts_with("http://127.0.0.1:"));
        assert!(!fb.api_fallback.enabled);

        // 切回 direct → 旧行为（空地址 + free-pool 标记）
        cfg.free_pool_mode = "direct".to_string();
        let fb = fallback_config(&cfg).expect("必须给出兜底");
        assert!(is_free_pool(&fb));
    }

    /// 不同写法的 base_url 都必须拼出同一个端点，且不出现双斜杠。
    #[test]
    fn endpoint_join_has_no_double_slash() {
        for raw in [
            "https://open.bigmodel.cn/api/paas/v4",
            "https://open.bigmodel.cn/api/paas/v4/",
            "https://open.bigmodel.cn/api/paas/v4/chat/completions/",
        ] {
            let endpoint = format!("{}/chat/completions", normalize_base_url(raw));
            assert_eq!(endpoint, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
            assert!(!endpoint["https://".len()..].contains("//"), "endpoint = {endpoint}");
        }
    }

    /// 前端传参优先：即使 brain.json 存了别的地址，也只用当前表单值。
    #[test]
    fn resolve_base_prefers_passed_value() {
        let mut cfg = BrainConfig::default();
        cfg.base_url = "https://open.bigmodel.cn/api/paas/v4/".to_string();
        assert_eq!(resolve_base(&cfg), "https://open.bigmodel.cn/api/paas/v4");
    }

    /// 国内与本地地址直连（绕过系统代理），海外地址保持默认代理策略。
    #[test]
    fn domestic_hosts_go_direct() {
        assert_eq!(host_of("https://open.bigmodel.cn/api/paas/v4"), "open.bigmodel.cn");
        assert!(is_direct_host("open.bigmodel.cn"));
        assert!(is_direct_host("chat.deepseek.com"));
        assert!(is_direct_host("127.0.0.1"));
        assert!(is_direct_host("localhost"));
        assert!(!is_direct_host("api.openai.com"));
        assert!(!is_direct_host(""));
    }

    /// 兜底生成只取最后一个 C++ 围栏块，忽略无关的其它语言块。
    #[test]
    fn extract_cpp_prefers_last_fenced_block() {
        let text = "先说明一下：\n```python\nprint('hi')\n```\n然后代码：\n```cpp\n#include <iostream>\nint main(){return 0;}\n```\n完成。";
        let code = extract_cpp(text).expect("应能提取 cpp 代码块");
        assert!(code.contains("int main"));
        assert!(!code.contains("print"));
    }

    /// 没有围栏时退到整段文本（只要看起来像 C++）。
    #[test]
    fn extract_cpp_accepts_plain_code() {
        let text = "  #include <iostream>\nint main(){return 0;}  ";
        assert_eq!(
            extract_cpp(text).as_deref(),
            Some("#include <iostream>\nint main(){return 0;}")
        );
        assert!(extract_cpp("抱歉，我无法完成这个请求。").is_none());
    }

    /// 多文件工程：三个代码块必须全部保留，并按 filename 标注合成，一个都不许丢。
    #[test]
    fn extract_cpp_keeps_every_file_in_multi_file_reply() {
        let text = "\
这是三个文件：

```cpp
// filename=src/main.cpp
#include \"math_utils.h\"
int main(){ return add(1,2); }
```

```cpp
// filename=src/math_utils.h
int add(int a, int b);
```

```cpp
// filename=src/math_utils.cpp
#include \"math_utils.h\"
int add(int a, int b){ return a + b; }
```
";
        let code = extract_cpp(text).expect("应能提取多文件");
        assert!(code.contains("filename=src/main.cpp"), "main.cpp 不能丢");
        assert!(code.contains("filename=src/math_utils.h"), "头文件不能丢");
        assert!(code.contains("filename=src/math_utils.cpp"), "math_utils.cpp 不能丢");
        // 三个围栏块，write_code 才能拆成三个文件
        assert_eq!(code.matches("```cpp").count(), 3);
    }

    /// 围栏标签自带路径 / 块前标题行标注，也要能识别出文件名。
    #[test]
    fn extract_cpp_reads_filename_from_fence_tag_and_heading() {
        let text = "```cpp src/main.cpp\n#include \"util.h\"\nint main(){return 0;}\n```\n\
**util.h**\n```cpp\n#pragma once\nint f();\n```\n";
        let code = extract_cpp(text).expect("应能提取");
        assert!(code.contains("filename=src/main.cpp"), "code={code}");
        assert!(code.contains("filename=src/util.h"), "code={code}");
    }

    /// 单文件回复必须原样返回代码体，不能被加上多余标注（保持老行为零风险）。
    #[test]
    fn extract_cpp_single_file_stays_raw() {
        let text = "```cpp\n#include <iostream>\nint main(){return 0;}\n```";
        assert_eq!(
            extract_cpp(text).as_deref(),
            Some("#include <iostream>\nint main(){return 0;}")
        );
    }

    /// 真实网关回复（无围栏，只用 // filename= 行分隔）：必须拆成三个文件，一个都不能吞。
    #[test]
    fn extract_cpp_splits_gateway_reply_without_fences() {
        let text = "// filename=src/math_utils.h\n#pragma once\n\nint add(int a, int b);\n\
// filename=src/math_utils.cpp\n#include \"math_utils.h\"\n\nint add(int a, int b) { return a + b; }\n\
// filename=src/main.cpp\n#include <iostream>\n#include \"math_utils.h\"\nint main(){ return add(1,2); }\n";
        let code = extract_cpp(text).expect("应能提取");
        assert!(code.contains("filename=src/main.cpp"), "code={code}");
        assert!(code.contains("filename=src/math_utils.h"), "code={code}");
        assert!(code.contains("filename=src/math_utils.cpp"), "code={code}");
        assert_eq!(code.matches("```cpp").count(), 3);
    }

    /// 未闭合围栏表示响应被截断：不得把 Markdown 与说明文字整体当成源码。
    #[test]
    fn extract_code_rejects_unclosed_fences() {
        let cpp = "下面是代码：\n```cpp\n#include <iostream>\nint main(){return 0;}";
        assert!(extract_cpp(cpp).is_none());

        let python = "下面是代码：\n```python\nimport sys\ndef main():\n    print(sys.version)";
        assert!(extract_dev_code(python, "python").is_none());

        let html = "下面是页面：\n```html\n<!DOCTYPE html>\n<html><body>ok</body></html>";
        assert!(extract_dev_code(html, "html").is_none());
    }

    /// 自愈解析：容忍代码块围栏和前后解释文字，只认 new_selector 字段。
    #[test]
    fn parse_new_selector_accepts_fenced_json() {
        let raw = "分析完毕：\n```json\n{\"new_selector\": \"textarea.chat-input\"}\n```\n希望对你有帮助。";
        assert_eq!(
            parse_new_selector(raw).unwrap(),
            "textarea.chat-input"
        );
        // 纯 JSON 也能解析
        assert_eq!(
            parse_new_selector("{\"new_selector\":\"div[contenteditable=true]\"}").unwrap(),
            "div[contenteditable=true]"
        );
    }

    /// 自愈解析：缺字段、非 JSON、选择器含换行都要拒绝（防注入脚本）。
    #[test]
    fn parse_new_selector_rejects_invalid() {
        assert!(parse_new_selector("没有找到合适的选择器").is_err());
        assert!(parse_new_selector("{\"selector\":\"textarea\"}").is_err());
        assert!(parse_new_selector("{\"new_selector\":\"\"}").is_err());
        assert!(parse_new_selector("{\"new_selector\":\"a\nb\"}").is_err());
    }

    /// 旧版 brain.json 没有 engine 字段时默认 rpa（向后兼容）。
    #[test]
    fn brain_config_without_engine_defaults_rpa() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat"}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.engine, "rpa");
    }

    /// 旧版 brain.json 没有 providers 字段时仍能解析（列表为空，等待迁移）。
    #[test]
    fn brain_config_without_providers_uses_defaults() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat"}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert!(cfg.providers.is_empty());
        assert!(cfg.active_provider_id.is_empty());
    }

    /// OpenAI / Ollama / 裸数组三种 /models 响应都能解析、去重且保持顺序。
    #[test]
    fn parse_models_supports_openai_and_ollama_shapes() {
        let openai = r#"{"object":"list","data":[{"id":"free-pool"},{"id":"siliconflow-free"},{"id":"Qwen3-30B"},{"id":"free-pool"}]}"#;
        assert_eq!(
            parse_models(openai),
            vec!["free-pool", "siliconflow-free", "Qwen3-30B"]
        );

        let ollama = r#"{"models":[{"name":"llama3:latest"},{"name":"qwen2.5:7b"}]}"#;
        assert_eq!(parse_models(ollama), vec!["llama3:latest", "qwen2.5:7b"]);

        let bare = r#"["free-pool","Qwen3-30B"]"#;
        assert_eq!(parse_models(bare), vec!["free-pool", "Qwen3-30B"]);

        assert!(parse_models("not json").is_empty());
        assert!(parse_models(r#"{"data":[]}"#).is_empty());
    }

    /// Provider 规范化：去空格、补 id、id 唯一、地址去掉误粘贴的端点后缀。
    #[test]
    fn providers_are_normalized_and_ids_unique() {
        let mut list = vec![
            Provider {
                id: "".to_string(),
                name: " 本地 DSH ".to_string(),
                base_url: " http://127.0.0.1:3000/v1/chat/completions/ ".to_string(),
                api_key: "  ".to_string(),
                model: " auto ".to_string(),
                api_kind: "openai".to_string(),
            },
            Provider {
                id: "siliconflow".to_string(),
                name: "硅基流动".to_string(),
                base_url: "https://api.siliconflow.cn/v1/".to_string(),
                api_key: " sk-x ".to_string(),
                model: " Qwen/Qwen3-14B ".to_string(),
                api_kind: "openai".to_string(),
            },
            Provider {
                id: "siliconflow".to_string(),
                name: "重复".to_string(),
                base_url: "https://api.siliconflow.cn/v1".to_string(),
                api_key: "".to_string(),
                model: "x".to_string(),
                api_kind: "openai".to_string(),
            },
        ];
        normalize_providers(&mut list);
        assert_eq!(list[0].id, "provider-1");
        assert_eq!(list[0].base_url, "http://127.0.0.1:3000/v1");
        assert_eq!(list[0].model, "auto");
        assert_eq!(list[1].api_key, "sk-x");
        assert_eq!(list[1].model, "Qwen/Qwen3-14B");
        assert_eq!(list[2].id, "siliconflow-2");
    }

    /// 激活 Provider 会覆盖顶层字段；id 失效时回退第一条。
    #[test]
    fn active_provider_overrides_legacy_fields() {
        let mut cfg = BrainConfig::default();
        cfg.providers = vec![
            Provider {
                id: "dsh-local".to_string(),
                name: "本地 DSH".to_string(),
                base_url: "http://127.0.0.1:3000/v1".to_string(),
                api_key: "".to_string(),
                model: "free-pool".to_string(),
                api_kind: "openai".to_string(),
            },
            Provider {
                id: "ollama".to_string(),
                name: "Ollama".to_string(),
                base_url: "http://127.0.0.1:11434/v1".to_string(),
                api_key: "".to_string(),
                model: "llama3".to_string(),
                api_kind: "openai".to_string(),
            },
        ];
        cfg.active_provider_id = "ollama".to_string();
        apply_active_provider(&mut cfg);
        assert_eq!(cfg.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(cfg.model, "llama3");

        cfg.active_provider_id = "missing".to_string();
        apply_active_provider(&mut cfg);
        assert_eq!(cfg.active_provider_id, "dsh-local");
        assert_eq!(cfg.model, "free-pool");
    }

    /// providers.json 支持裸数组与带 activeId 的对象两种写法。
    #[test]
    fn providers_doc_accepts_array_and_wrapped() {
        let list = r#"[{"id":"dsh-local","name":"本地 DSH 引擎","base_url":"http://127.0.0.1:3000/v1","api_key":"","model":"auto"}]"#;
        let doc: ProvidersDoc = serde_json::from_str(list).unwrap();
        match doc {
            ProvidersDoc::List(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].base_url, "http://127.0.0.1:3000/v1");
            }
            ProvidersDoc::Wrapped { .. } => panic!("裸数组应解析为 List"),
        }

        let wrapped = r#"{"activeId":"siliconflow","providers":[{"id":"siliconflow","name":"硅基流动","baseUrl":"https://api.siliconflow.cn/v1","apiKey":"sk-x","model":"Qwen/Qwen3-14B"}]}"#;
        let doc: ProvidersDoc = serde_json::from_str(wrapped).unwrap();
        match doc {
            ProvidersDoc::Wrapped { active_id, providers } => {
                assert_eq!(active_id, "siliconflow");
                assert_eq!(providers[0].model, "Qwen/Qwen3-14B");
            }
            ProvidersDoc::List(_) => panic!("对象应解析为 Wrapped"),
        }
    }

    /// E2E 闭环：真实网关模型 + HTML 提示词 → 返回 HTML → extract_dev_code 提取成功。
    /// 直接验证 860f2d4 的修复（此前硬编码 C++ 提示词导致 H5 被判「没有找到 C++ 代码块」）。
    /// 测试进程自启网关（gateway_token 同进程匹配），真实调上游免 Key 模型。
    /// 外网/模型临时不可用时打印警告不硬断（网络类容错），成功则严格断言 HTML 骨架。
    #[tokio::test(flavor = "multi_thread")]
    async fn e2e_generate_html_real_model_and_extract() {
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("探测空闲端口失败");
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        crate::gateway::start_server(port, port)
            .await
            .expect("测试网关启动失败");

        let cfg = BrainConfig {
            enabled: true,
            engine: "api".to_string(),
            base_url: format!("http://127.0.0.1:{port}/v1"),
            model: "gpt-oss-20b".to_string(),
            api_kind: default_api_kind(),
            api_key: crate::gateway::gateway_token(),
            cross_review: false,
            timeout_ms: 90_000,
            api_fallback: ApiFallback::default(),
            debate: DebateConfig::default(),
            providers: Vec::new(),
            active_provider_id: String::new(),
            manual_api_mode: false,
            free_pool_shuffle: false,
            embedding_model: String::new(),
            disable_reasoning: false,
            free_pool_mode: String::new(),
        };
        let text = match chat(
            &cfg,
            DEV_SYSTEM_HTML,
            "写一个 1-100 猜数字小游戏：提示大了/小了/猜对，纯 HTML5 单文件",
            8000,
        )
        .await
        {
            Ok(t) => t,
            Err(e) => {
                eprintln!("[e2e-html] ⚠️ 真实模型调用失败（外网/模型临时不可用），跳过断言：{e}");
                return;
            }
        };
        let code = extract_dev_code(&text, "html")
            .unwrap_or_else(|| panic!("应提取到 HTML 代码块，原文预览：{}", clip_chars(&text, 200)));
        let lower = code.to_lowercase();
        assert!(
            lower.contains("<html") || lower.contains("<!doctype"),
            "提取的代码应含 HTML 骨架，预览：{}",
            clip_chars(&code, 200)
        );
        eprintln!(
            "[e2e-html] ✅ 真实模型返回 HTML 并提取成功，{} 字节，预览：{}",
            code.len(),
            clip_chars(&code, 120)
        );
    }

    // ---------------------------------------------------------------------
    // 场景A/B/C 真实 e2e（接本地免 Key 网关 127.0.0.1:8787，真实模型）。
    // 用 `cargo test --lib brain::tests::e2e_scene_ -- --ignored --nocapture` 触发。
    // 网络/网关临时不可用时打印警告跳过（同 e2e-html 网络容错模式）。
    // ---------------------------------------------------------------------

    /// 本地免 Key 网关探活：TCP 连接 `127.0.0.1:8787` 可达即视为可用。
    /// 用纯 TCP 而非 HTTP 探活——避免 reqwest 受系统代理/连接复用间歇影响
    /// （curl 直连 200 但 reqwest 偶发失败）。重试 3 次。
    async fn local_gateway_alive() -> bool {
        // 指纹式发现（V8.4.35）：只看 8787 的 TCP 是否在听，会把抢占 8787 的第三方
        // free-gateway（DeepSeek Harness 插件）误判成自家网关，e2e 于是带着错的前提开跑。
        // 改为按平台指纹盲扫 8787..=8791，只有真·平台网关才算在线。
        for _ in 0..3 {
            if crate::commands::plugins::discover_gateway_on_ports(
                &crate::commands::plugins::GATEWAY_DISCOVER_PORTS,
            )
            .await
            .is_ok()
            {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        }
        false
    }

    /// 场景A：感知救场 —— 空项目 + 「在现有贪吃蛇代码上加得分显示」。
    ///
    /// 期望主脑表现（真实智商验证）：先感知发现项目为空（list_dir / 空项目状态标记），
    /// 然后主动 `ask_user` 问「当前项目为空，是否从零写一个贪吃蛇」；我们自动回答
    /// 「从零写一个贪吃蛇」，主脑应继续 write_file → 编译。全程事件流打到 stderr 作为真实日志。
    #[ignore = "requires-net: 真实链路：需本地免Key网关127.0.0.1:8787在跑 + 外网免费模型，手动 cargo test --ignored 触发"]
    #[tokio::test(flavor = "multi_thread")]
    async fn e2e_scene_a_perception_rescue() {
        if !local_gateway_alive().await {
            eprintln!("[sceneA] ⚠️ 本地免 Key 网关 8787 不可达，跳过真实链路（需网关在跑）");
            return;
        }
        let root = std::env::temp_dir().join(format!("wte_sceneA_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        eprintln!("[sceneA] 空项目根目录：{}", root.display());

        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log_c = log.clone();
        let outcome = brain_protocol_build(
            &root,
            "在现有的贪吃蛇代码上加个得分显示",
            None,
            6,
            None,
            None,
            move |kind: &str, target: String, payload: String| {
                let line = format!("[{}] {} :: {}", kind, target, clip_chars(&payload, 400));
                log_c.lock().unwrap_or_else(|e| e.into_inner()).push(line);
                // ask_user 挂起：自动以「从零写一个贪吃蛇」回答（模拟用户选择）
                if kind == "ask" {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&payload) {
                        if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                            eprintln!(
                                "[sceneA] ▶ 捕获 ask_user，自动回答「从零写一个贪吃蛇」（id={id}）"
                            );
                            let _ = crate::orchestrator::resolve_ask(id, "从零写一个贪吃蛇");
                        }
                    }
                }
            },
        )
        .await;

        let lines = log.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for l in &lines {
            eprintln!("[sceneA-event] {l}");
        }
        match outcome {
            Ok(o) => {
                eprintln!("[sceneA] ✅ success=true exe={:?}", o.exe_path);
                for l in &o.log {
                    eprintln!("[sceneA-brain] {l}");
                }
                let has_ask = lines.iter().any(|l| l.starts_with("[ask]"));
                let has_observe = lines
                    .iter()
                    .any(|l| l.starts_with("[log]") && (l.contains("感知") || l.contains("list_dir")));
                eprintln!(
                    "[sceneA] 摘要：感知动作={has_observe} · 触发ask_user={has_ask} · 编译产物={:?}",
                    o.exe_path
                );
            }
            Err(e) => {
                eprintln!("[sceneA] ⚠️ error={} {}", e.code, e.message);
            }
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 场景A'（歧义版）：感知救场 + ask_user —— 项目里有**多个**源文件，
    /// 用户说「在现有的贪吃蛇代码上加个得分显示」。主脑无法判断哪个是贪吃蛇
    /// （真实歧义，互斥分支），应走感知（list_dir）→ ask_user 问「改哪个文件」。
    /// 自动回答「game.cpp」，主脑应据此继续。
    #[ignore = "requires-net: 真实链路：需本地免Key网关127.0.0.1:8787在跑 + 外网免费模型，手动 cargo test --ignored 触发"]
    #[tokio::test(flavor = "multi_thread")]
    async fn e2e_scene_a2_ambiguous_perception_ask() {
        if !local_gateway_alive().await {
            eprintln!("[sceneA2] ⚠️ 本地免 Key 网关 8787 不可达，跳过真实链路");
            return;
        }
        let root = std::env::temp_dir().join(format!("wte_sceneA2_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        // 两个源文件制造歧义：一个贪吃蛇雏形、一个无关程序
        let _ = std::fs::write(
            root.join("game.cpp"),
            "#include <iostream>\nstruct Point{int x,y;};\nint main(){std::cout<<\"snake\";return 0;}\n",
        );
        let _ = std::fs::write(
            root.join("hello.cpp"),
            "#include <iostream>\nint main(){std::cout<<\"hello\";return 0;}\n",
        );
        eprintln!("[sceneA2] 歧义项目根目录：{}（game.cpp + hello.cpp）", root.display());

        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log_c = log.clone();
        let outcome = brain_protocol_build(
            &root,
            "在现有的贪吃蛇代码上加个得分显示",
            None,
            6,
            None,
            None,
            move |kind: &str, target: String, payload: String| {
                let line = format!("[{}] {} :: {}", kind, target, clip_chars(&payload, 400));
                log_c.lock().unwrap_or_else(|e| e.into_inner()).push(line);
                if kind == "ask" {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&payload) {
                        if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                            eprintln!("[sceneA2] ▶ 捕获 ask_user，自动回答「game.cpp」（id={id}）");
                            let _ = crate::orchestrator::resolve_ask(id, "game.cpp");
                        }
                    }
                }
            },
        )
        .await;

        let lines = log.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for l in &lines {
            eprintln!("[sceneA2-event] {l}");
        }
        let has_ask = lines.iter().any(|l| l.starts_with("[ask]"));
        let has_observe = lines.iter().any(|l| l.starts_with("[log]") && l.contains("感知"));
        match &outcome {
            Ok(o) => {
                eprintln!("[sceneA2] ✅ success exe={:?}", o.exe_path);
                // 保留产物供截图：复制到 docs/media/scene_snake.exe
                if let Some(exe) = &o.exe_path {
                    let dest = std::path::Path::new(
                        "D:\\WebToExeLhm 工业级多智能体工作台\\docs\\media\\scene_snake.exe",
                    );
                    if let Ok(_) = std::fs::copy(exe, dest) {
                        eprintln!("[sceneA2] 📸 产物已保留：{}", dest.display());
                    }
                }
                for l in &o.log {
                    eprintln!("[sceneA2-brain] {l}");
                }
            }
            Err(e) => eprintln!("[sceneA2] ⚠️ error={} {}", e.code, e.message),
        }
        eprintln!(
            "[sceneA2] 摘要：感知动作={has_observe} · 触发ask_user={has_ask}"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 场景B：记忆召回 —— 预置历史修复经验，制造同类编译错误，
    /// 验证 recall_fix 加权匹配能命中【历史修复经验】并帮助主脑一次改对。
    ///
    /// 两层证据：
    ///  1) 单元：直接喂编译错误特征 → recall_fix 命中并返回修复要点；
    ///  2) 集成：真实跑主脑修复坏项目（缺 <vector>），观察是否最终编译成功。
    #[ignore = "requires-net: 真实链路：需本地免Key网关127.0.0.1:8787在跑 + 外网免费模型，手动 cargo test --ignored 触发"]
    #[tokio::test(flavor = "multi_thread")]
    async fn e2e_scene_b_memory_recall() {
        if !local_gateway_alive().await {
            eprintln!("[sceneB] ⚠️ 本地免 Key 网关 8787 不可达，跳过真实链路");
            return;
        }
        // ---- 1) 预置历史修复经验（写真实 memory 库，去重 by error）----
        let err_sig = "main.cpp:2:5: error: 'vector' is not a member of 'std'";
        let fix = "在 main.cpp 顶部添加 #include <vector> 后重新编译即可通过";
        let _ = crate::memory::memory_remember_fix(err_sig.into(), fix.into(), None).await;

        // ---- 2) 单元证据：recall_fix 命中 ----
        let recalled = crate::memory::recall_fix(err_sig);
        eprintln!(
            "[sceneB] 单元：recall_fix(「{err_sig}」) => {:?}",
            recalled.as_deref()
        );
        assert!(
            recalled.as_deref() == Some(fix),
            "recall_fix 应命中预置的历史修复经验"
        );

        // ---- 3) 集成：真实跑主脑修复坏项目 ----
        let root = std::env::temp_dir().join(format!("wte_sceneB_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        // 坏代码：用了 std::vector 但缺 #include <vector>
        let _ = std::fs::write(
            root.join("main.cpp"),
            "#include <iostream>\nint main(){ std::vector<int> v; v.push_back(1); std::cout<<v.size(); return 0; }\n",
        );
        eprintln!("[sceneB] 坏项目根目录：{}（main.cpp 缺 <vector>）", root.display());

        let log = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log_c = log.clone();
        let outcome = brain_protocol_build(
            &root,
            "编译当前项目并修复所有编译错误",
            None,
            6,
            None,
            None,
            move |kind: &str, target: String, payload: String| {
                let line = format!("[{}] {} :: {}", kind, target, clip_chars(&payload, 300));
                log_c.lock().unwrap_or_else(|e| e.into_inner()).push(line);
            },
        )
        .await;

        let lines = log.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for l in &lines {
            eprintln!("[sceneB-event] {l}");
        }
        match &outcome {
            Ok(o) => {
                eprintln!("[sceneB] ✅ 集成：主脑修复成功 exe={:?}", o.exe_path);
                for l in &o.log {
                    eprintln!("[sceneB-brain] {l}");
                }
            }
            Err(e) => eprintln!("[sceneB] ⚠️ 集成：error={} {}", e.code, e.message),
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 场景C：断点续传与缝合 —— 拿半截「500 行数据大屏」HTML（抓取被故意打断、缺闭合标签），
    /// 调 Refiner API 缝合，验证补全闭合标签（</body></html>）后能被下游消费（code_needs_refine 判完整）。
    #[ignore = "requires-net: 真实链路：需本地免Key网关127.0.0.1:8787在跑 + 外网免费模型，手动 cargo test --ignored 触发"]
    #[tokio::test(flavor = "multi_thread")]
    async fn e2e_scene_c_refine_suture() {
        if !local_gateway_alive().await {
            eprintln!("[sceneC] ⚠️ 本地免 Key 网关 8787 不可达，跳过真实链路");
            return;
        }
        // 模拟 500 行数据大屏抓取被截断：有 body 内容但缺 </body></html>
        let fragment = r#"<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>数据大屏</title><style>
body{background:#060b1a;color:#fff}.kpi{width:200px;height:120px;border:1px solid #22d3ee;border-radius:12px}
</style></head><body><div class="kpi"><div class="n">474</div><div class="l">测试</div></div>
<div class="kpi"><div class="n">8</div><div class="l">动作</div></div><div class="kpi"><div class="n">10.2</div><div class="l">MB</div></div>"#;
        eprintln!("[sceneC] 碎片代码 {} 字符（缺闭合 </body></html>）", fragment.chars().count());

        // 缝合前完整性判定
        let needs = crate::orchestrator::code_needs_refine(fragment);
        eprintln!("[sceneC] code_needs_refine 缝合前 => {needs}（应为 true，需缝合）");

        // Refiner 缝合（真实模型）
        let out = refine_code(fragment, Some("html")).await;
        eprintln!("[sceneC] refine_code => ok={} note={:?}", out.ok, out.note);
        assert!(out.ok, "Refiner 缝合应成功：{:?}", out.note);
        let code = out.code;
        let lower = code.to_lowercase();
        eprintln!(
            "[sceneC] 缝合后 {} 字符（refined={}）",
            code.chars().count(),
            out.refined
        );
        assert!(
            lower.contains("</html>"),
            "缝合后应补全 </html> 闭合标签：{}",
            clip_chars(&code, 200)
        );
        assert!(
            lower.contains("</body>"),
            "缝合后应补全 </body> 闭合标签：{}",
            clip_chars(&code, 200)
        );
        // 缝合后完整性判定：已完整则不需要再缝（或至少比碎片完整）
        let needs_after = crate::orchestrator::code_needs_refine(&code);
        eprintln!("[sceneC] code_needs_refine 缝合后 => {needs_after}");
        eprintln!(
            "[sceneC] ✅ Refiner 缝合闭环：碎片 → 补全闭合标签 → 可被下游消费"
        );
    }

    fn provider(id: &str, base: &str, key: &str, model: &str) -> Provider {
        Provider {
            id: id.to_string(),
            name: id.to_string(),
            base_url: base.to_string(),
            api_key: key.to_string(),
            model: model.to_string(),
            api_kind: "openai".to_string(),
        }
    }

    /// 自动择优标记必须原样保留：save_config 会调 apply_active_provider 并落盘，
    /// 之前这里把 "auto" 改写成选中通道的真实 id → 「设为自动择优 → 保存 → 重开设置页」
    /// 读回真实 id，界面又变回「手动选择」（刘总实测的这条）。
    #[test]
    fn apply_active_provider_keeps_auto_marker() {
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.base_url = String::new();
        cfg.model = "auto".to_string();
        cfg.providers = vec![provider("p1", "https://api.example.com/v1", "sk-1", "gpt-x")];
        apply_active_provider(&mut cfg);
        assert_eq!(cfg.active_provider_id, AUTO_PROVIDER_MARKER);
        // 顶层字段不能被某条通道的条件覆盖（真正的选择在请求期做）
        assert!(cfg.base_url.is_empty());
        assert_eq!(cfg.model, "auto");
    }

    /// auto 且一条已填 Key 的通道都没有 → 不能把自动模式解析成空地址去打请求。
    /// 2026-12-18 起默认落到本地网关（`gateway`），显式 `direct` 才回退内置免费池。
    #[test]
    fn auto_route_without_keys_never_leaves_empty_base_url() {
        for (mode, want_free_pool) in [("", false), ("gateway", false), ("direct", true)] {
            let mut cfg = BrainConfig::default();
            cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
            cfg.free_pool_mode = mode.to_string();
            cfg.providers = vec![
                provider("p1", "https://api.example.com/v1", "", "gpt-x"),
                provider("p2", "https://api2.example.com/v1", "", "gpt-y"),
            ];
            let routed = auto_route_cfg(&cfg, "帮我写个贪吃蛇");
            if want_free_pool {
                assert!(is_free_pool(&routed), "mode={mode:?} 应落到内置免费池");
                assert!(routed.base_url.is_empty(), "mode={mode:?}");
            } else {
                assert!(!is_free_pool(&routed), "mode={mode:?} 不得外跳匿名池");
                assert!(
                    routed.base_url.starts_with("http://127.0.0.1:"),
                    "mode={mode:?} 应落本地网关，实际 = {:?}",
                    routed.base_url
                );
            }
        }
    }

    /// 有已填 Key 的通道时，auto 路由按任务挑通道（不再吃存下来的顶层配置）。
    #[test]
    fn auto_route_with_key_picks_real_provider() {
        let mut cfg = BrainConfig::default();
        cfg.active_provider_id = AUTO_PROVIDER_MARKER.to_string();
        cfg.base_url = "http://127.0.0.1:8787/v1".to_string();
        cfg.model = "auto".to_string();
        cfg.providers = vec![
            provider("p1", "https://api.example.com/v1", "", "gpt-x"),
            provider("p2", "https://api2.example.com/v1", "sk-2", "gpt-y"),
        ];
        let routed = auto_route_cfg(&cfg, "写个网页");
        assert_eq!(routed.base_url, "https://api2.example.com/v1");
        assert_eq!(routed.model, "gpt-y");
        assert_eq!(routed.api_key, "sk-2");
    }

    /// 免费池通道级冷却（2026-12-18 实测驱动）：
    /// 实测 pollinations 匿名请求在 402/503 之间抖、OVH 对本机 IP 全模型 429，
    /// 两侧都不通时每个请求都白撞一趟。冷却窗口必须能自动到期（无后台任务），
    /// 且只对「确定性拒服务」生效——超时/连接失败不能把通道关 10 分钟。
    #[test]
    fn free_provider_cooling_window_and_trigger_scope() {
        use free_pool::{free_provider_cooling, set_provider_cool, should_cool};

        // 1) 冷却窗口：刚打入 → 命中
        assert!(!free_provider_cooling("test-cool-a"));
        set_provider_cool("test-cool-a", Instant::now() + Duration::from_secs(600));
        assert!(free_provider_cooling("test-cool-a"));

        // 2) 到期自动失效：不需要任何后台清理任务
        set_provider_cool("test-cool-a", Instant::now() - Duration::from_secs(1));
        assert!(
            !free_provider_cooling("test-cool-a"),
            "冷却必须按时刻自动到期"
        );

        // 3) 只有确定性拒服务才冷却
        for code in [
            "BRAIN_RATE_LIMITED",
            "BRAIN_PAYMENT_REQUIRED",
            "BRAIN_HTTP_ERROR",
            "BRAIN_UPSTREAM_DOWN",
        ] {
            assert!(should_cool(code), "{code} 属于确定性拒服务，应冷却");
        }
        for code in [
            "BRAIN_UNAVAILABLE",
            "BRAIN_FREE_POOL_DOWN",
            "BRAIN_FREE_POOL_TIMEOUT",
        ] {
            assert!(!should_cool(code), "{code} 是瞬时故障，不该冷却");
        }
    }

    /// 免费池失败原因必须如实：历史坑是无论 402/429/5xx/全冷却都写「响应超时」，
    /// 排查时被带偏去查网络，而 2026-12-18 实测真实原因是 402 付费墙。
    #[test]
    fn free_pool_failure_message_reports_real_reason() {
        use free_pool::free_pool_failure_message;

        // 一条原因都没有 = 根本没发请求（全通道冷却/额度不足），不能说「超时」
        let m = free_pool_failure_message(&[], "已使用本地正则清洗");
        assert!(m.contains("没有可用通道"), "空原因要说清是没通道：{m}");
        assert!(!m.contains("超时"), "没发请求就别提超时：{m}");

        // 有原因必须带出来：真实状态码 + 通道名，缺一不可
        let m = free_pool_failure_message(
            &[
                "A=pollinations 免费池要求付费 (402)：匿名免费额度已用尽".to_string(),
                "B=ovh 冷却中".to_string(),
            ],
            "已使用本地正则清洗",
        );
        assert!(m.contains("402"), "必须带真实状态码：{m}");
        assert!(m.contains("pollinations"), "必须带通道名：{m}");
        assert!(m.contains("ovh"), "第二级原因也要带：{m}");
        assert!(!m.contains("超时"), "原因明确时不许再说超时：{m}");
    }

    /// 免费池联网体检（默认 ignored，不参与回归）。
    ///
    /// 用法：`cargo test --lib -j 1 free_pool_live_check -- --ignored --nocapture`
    ///
    /// 只打印实况、不做断言——它是诊断工具，不是回归用例：免费池哪天全挂是常态，
    /// 断言会让测试永远红。要回答的问题是「现在还能不能用、挂在哪一步」。
    /// 2026-12-18 用同一套探测得出的结论见 `docs/ROADMAP.md` F1/F2。
    #[tokio::test]
    #[ignore = "requires-net: 免费池真实可用性探测（需外网）"]
    async fn free_pool_live_check() {
        let client = match reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                println!("[live] 客户端初始化失败：{e}");
                return;
            }
        };

        // 1) pollinations 目录：模型数与 reasoning 标记
        match client.get("https://text.pollinations.ai/models").send().await {
            Ok(r) => {
                let status = r.status().as_u16();
                let text = r.text().await.unwrap_or_default();
                let head: String = text.chars().take(500).collect();
                println!("[live] pollinations /models → HTTP {status} {head}");
            }
            Err(e) => println!("[live] pollinations /models → 连接失败：{e}"),
        }

        // 2) pollinations 匿名 chat（free_pool 首选通道）
        let body = serde_json::json!({
            "model": free_pool::FREE_POLL_MODEL,
            "messages": [{ "role": "user", "content": "say ok" }],
            "max_tokens": 32,
        });
        match client
            .post(free_pool::FREE_POLL_URL)
            .json(&body)
            .send()
            .await
        {
            Ok(r) => println!("[live] pollinations chat → HTTP {}", r.status().as_u16()),
            Err(e) => println!("[live] pollinations chat → 连接失败：{e}"),
        }

        // 3) OVH 匿名 chat（free_pool 备选通道）
        let body = serde_json::json!({
            "model": free_pool::FREE_OVH_MODEL,
            "messages": [{ "role": "user", "content": "say ok" }],
            "max_tokens": 32,
        });
        match client
            .post(free_pool::FREE_OVH_URL)
            .json(&body)
            .send()
            .await
        {
            Ok(r) => println!("[live] OVH chat → HTTP {}", r.status().as_u16()),
            Err(e) => println!("[live] OVH chat → 连接失败：{e}"),
        }
    }

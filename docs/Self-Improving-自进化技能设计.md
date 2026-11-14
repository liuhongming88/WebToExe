# Self-Improving 自进化技能 · 设计文档

> WebToExe 工业级多智能体工作台 V8.0 · 刘总提出「Self-Improving 自进化技能」四级别需求
> 本文档覆盖：理念、四级别架构、已落地实现（级别一/二/三）、演进方向（级别四）、安全红线、数据流。
> 状态：级别一/二/三 **已落地**（代码 + 门禁全绿），级别四为演进路线。

---

## 一、核心理念

**自进化 = 把「主脑自己怎么改对的」沉淀为可持续复用的资产。** 传统 AI 编码助手每次遇到同类问题都从零推理；本特性让主脑把一次成功修复的经验固化下来，下次同类场景直接调用，越用越强、越用越准。

三阶模型：

```
遭遇报错 → 工具循环改码 → 编译成功
        │（闭环达成）
        ├─ ① 沉淀「报错→修法」记忆        （级别一 · 策略自进化）
        ├─ ② 打包「成功步骤」为新技能      （级别二 · 技能自组装）
        └─ ③ 获得「修改自己源码」的能力    （级别三 · 源码自举）
```

级别一让主脑**记住**怎么改对；级别二让主脑**固化成技能**；级别三让主脑**升级自身**。三者递进，从「记住经验」到「改写自己」。

---

## 二、级别一 · 策略自进化（已落地）

### 2.1 闭环定义
主脑经历 **编译失败 → 工具循环改码 → 编译成功** 的完整闭环后，自动触发一次后台反思。

### 2.2 三要素反思
后台 API 总结以下三要素，作为一条 FixMemory 写入 `error_fixes.json`：
1. **用户需求是什么**（`req` 字段）
2. **报错是什么**（`error` 字段）
3. **最终是怎么改对的**（`fix` 字段，由 `summarizeToolSteps` 从工具循环步骤提取）

### 2.3 实现位置
| 组件 | 职责 |
|---|---|
| `app/src/stores/agent.ts` | `rescueWithTools` 成功 → 写 `selfEvoCtx`（暂存反思上下文）；`finishSuccess` 闭环确认后 → `selfReflect`（后台静默） |
| `app/src/stores/agent.ts` | `selfReflect` / `selfReflectSummary`：fire-and-forget 后台 API 总结三要素，模型不可用回退硬编码兜底 |
| `app/src-tauri/src/memory.rs` | `FixMemory` 加 `req` 字段（`#[serde(default)]` 兼容旧库）；`memory_remember_fix` 加第三参 |
| `app/src/api/invoke.ts` | `memoryRememberFix(error, fix, req?)` 桥接 + `FixMemory.req` 类型 |
| `app/src/stores/memory.ts` | `rememberFix(error, fix, req?)` 第三参透传 |

### 2.4 关键不变量
- **静默**：`void this.selfReflect(ctx)`，绝不 await、绝不阻塞前台等待。
- **绝不丢记忆**：模型不可用 → 回退既有硬编码文案，FixMemory 照常写入。
- **旧库兼容**：`req` 缺省空串，旧 `error_fixes.json` 反序列化不炸。

---

## 三、级别二 · 技能自组装（已落地）

### 3.1 能力定义
ExtensionHub【已安装】Tab 新增「组合技能」子标签。主脑在一次复杂任务成功后，把那段 **成功执行的 JSON-RPC 调用序列**（toolLoop.steps）打包成一个 `.js` 技能插件，存为新技能。

### 3.2 组装目标（插件契约）
```
plugins/combo-<ts>/
├── plugin.json      type=skill，methods=["getSystemPrompt","runSteps"]，combo:true
├── index.mjs        JSON-RPC over stdio：get_system_prompt 返回「成功步骤 SOP」；
│                    runSteps 返回步骤元数据供主脑/前端复现
└── .contract.json   安装回执（source="combo-assemble"，stepCount）
```
主脑经 `query_external_skills`（methods 含 getSystemPrompt）感知该技能，选中后获得这套「怎么改对的」SOP。

### 3.3 实现位置
| 组件 | 职责 |
|---|---|
| `app/src-tauri/src/commands/plugins.rs` | `assemble_combo_skill` 命令 + `assemble_combo_skill_in`（staging 原子写入 → rename）+ `combo_skill_index_mjs`（占位符替换生成 index.mjs，避免 format! 大括号转义坑） |
| `app/src/stores/agent.ts` | `lastComboSteps`：rescueWithTools 成功处缓存 loop.steps |
| `app/src/components/ExtensionHub.vue` | 【已安装】Tab 子标签「插件/技能 ｜ 组合技能」，展示可组装步骤 + 命名 + 一键组装 |
| `app/src/api/invoke.ts` | `assembleComboSkill` 桥接 + `ComboStep` 类型 |

### 3.4 安全约束
- 只取**成功执行**的真实动作类步骤（apply_patch / write_file / read_file / compile / run / build / check_env / grep），剔除噪音。
- 步骤裁剪 ≤64 步、参数截断 ≤180 字符，防 Prompt 膨胀/注入。
- 组装经 staging 原子写入，杜绝半成品目录。

---

## 四、级别三 · 源码自举（已落地）

### 4.1 能力定义
开发者模式设置新增**危险开关【允许主脑修改自身源码】**。开启后：
1. 主脑 System Prompt 注入「你的工作区是 WebToExeLhm 源码，你可以修改自己」；
2. 暴露 `read_self_source` / `apply_self_patch` 两个工具。

### 4.2 实现位置
| 组件 | 职责 |
|---|---|
| `app/src/stores/devmode.ts` | `allowBrainSelfEdit` state + `setAllowBrainSelfEdit`（localStorage 持久化 `__wte_brain_selfedit`，默认关） |
| `app/src-tauri/src/commands/plugins.rs` | `get_self_source_root` 命令（复用 `app::source_root()`：package.json + src-tauri/tauri.conf.json 判定） |
| `app/src/stores/toolRegistry.ts` | `read_self_source` / `apply_self_patch` 注册 + `isToolAvailable` 动态过滤（受开关控制） |
| `app/src/stores/agent.ts` | `selfEvoSystemBlock()`：开关开启时在【用户需求】前注入源码自举 Prompt 块 |
| `app/src/components/dev/DevTerminal.vue` | 「＋ 菜单」加危险开关项（danger 样式，开/关态提示） |
| `app/src/api/invoke.ts` | `getSelfSourceRoot` 桥接 |

### 4.3 安全红线（源码自举 · 高危）
- **默认关闭**：危险开关绝不默认放行，需开发者模式 + 用户显式开启。
- **只允许精确补丁**：`apply_self_patch` 仅支持 SEARCH/REPLACE，**拒绝整文件覆盖自身源码**——防止主脑失控把自身写坏。
- **先读后改**：Prompt 硬性要求「修改前必须先 read_self_source 确认现状；补丁失败绝不重试硬改」。
- **改动提示**：`.rs` 改动需重启 tauri 生效（`selfUpdateHint` 标注），前端改动热重载。
- **发行版无源码**：已安装发行版 `source_root()` 返回 None → 工具抛结构化错误，绝不静默。

---

## 五、级别四 · 演进方向（未实现，设计蓝图）

| 方向 | 目标 | 前置 |
|---|---|---|
| 组合技能自动触发 | 复杂任务成功后**自动**打包（当前手动一键），或按「同类报错命中」自动加载组合技能 | 级别二 + 报错指纹匹配 |
| 跨会话技能持久化 | 组合技能 + FixMemory 随发行版同步（Gitee 下发 skill-rank 同通道） | 级别二 + 发布流 |
| 自举沙箱 | apply_self_patch 自改前**自动快照原始内容**到独立备份库，改坏用 `rollback_self_patch` 一键还原（✅ 已落地：`patch.rs` 文件快照实现——无 git 依赖、不触活仓库、跨会话稳定，安全性等价且比 git diff 更简单） | 级别三 + 备份库 |
| 自进化评估 | 记录「自进化修复后任务成功率」+ FixMemory 沉淀数，量化进化收益（✅ 已落地：`evoMetrics.ts`——selfEvoCtx 建立记应用、finishSuccess 记胜、stop(failed) 记败、selfReflect 记沉淀；localStorage 跨会话累计，ExtensionHub 组合面板展示） | 级别一 + trace |

---

## 六、安全红线汇总

1. **源码自举默认关**，且只允许精确补丁，禁止整文件覆盖（级别三）。
2. **自进化反思绝不阻塞前台**，模型不可用回退兜底，绝不丢记忆（级别一）。
3. **组装步骤只取成功动作**，裁剪防膨胀（级别二）。
4. **主脑永不「自证已确认」**：高危写操作仍走安全网关（`security/gate.rs`）用户确认，自进化不豁免（全局铁律）。

---

## 七、数据流图

```
toolLoop.steps（成功步骤）
      │
      ├─ summarizeToolSteps ──► selfEvoCtx ──► finishSuccess ──► selfReflect ──► FixMemory{error,fix,req}
      │                                                              │
      └─ lastComboSteps ──► ExtensionHub 组合技能 ──► assemble_combo_skill ──► plugins/combo-<ts>/
                                                                                    └─ 主脑 query_external_skills 感知
devmode.allowBrainSelfEdit ──► isToolAvailable ──► read_self_source / apply_self_patch
                          └──► selfEvoSystemBlock ──► System Prompt「你可以修改自己」
```

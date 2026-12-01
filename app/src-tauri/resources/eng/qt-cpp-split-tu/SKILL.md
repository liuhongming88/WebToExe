---
name: qt-cpp-split-tu
description: Qt6/C++ 大文件按主题拆分为多个翻译单元（.cpp）。适用于单文件上千行、类方法实现混杂的页面/服务类。核心约束：类定义不动、方法体原样迁移、全量 include 保底、不写占位实现、功能覆盖清单核对。
---

# Qt6 C++ 大文件拆分（按主题 → 多 TU）

将一个单文件（通常 800~1500+ 行）的 C++ 类实现，按主题拆成多个 `.cpp` 翻译单元，**类定义（头文件）零改动**，每个方法的实现原样迁移到对应主题文件。

## 适用场景

- 单个 `.cpp` 超过 600 行，职责混杂（UI 骨架 + 业务逻辑 + 数据渲染 + 异步流程全揉一起）
- Qt `QWidget`/`QObject` 派生类，方法多、信号槽多
- 用户偏好：不引入新依赖、不整文件重写、方法体原样迁移、范围可控

## 核心原则（不可违反）

1. **类定义不动**：`.h` 头文件（`class Foo : public QWidget { ... }`）一行不改，所有声明、`Q_OBJECT`、成员变量、信号槽保持原样
2. **方法体原样迁移**：从原 `.cpp` 把方法实现块（含签名、注释、函数体）逐行搬到新 `.cpp`，不重写、不优化、不顺便"清理"
3. **全量 include 保底**：每个新 `.cpp` 顶部**完整复制**原文件的 include 块（Qt 头 + 项目头），宁可冗余也不漏。漏一个 include 就编译失败，冗余零成本
4. **不写占位实现**：只迁移原文件中已存在且可独立编译的方法；若头文件声明了但原 `.cpp` 没实现，**不要**在新文件里写空壳/占位——先定位真实实现位置
5. **原文件保留为主文件**：不删除原 `.cpp`，把它瘦身成"UI 骨架"（构造/setupUi/setBusy/resizeEvent 等基础设施）

## 标准工作流程（SOP）

### Step 1 — 摸清结构

```
Read <class>.h          # 拿到完整方法清单（public/private/slots/signals）
Grep "^<ret>.* ClassName::" in <class>.cpp   # 列出所有方法定义的行号
```

- 统计方法总数 N
- 按主题分组（见下方常见分组）
- 画出覆盖表：方法名 → 目标文件

### Step 2 — 设计分组

常见主题分组（按职责，不按字母）：

| 文件后缀 | 典型内容 |
|---|---|
| `<class>.cpp`（主） | ctor / setupUi / setBusy / resizeEvent / 事件过滤器 |
| `<class>_snapshot.cpp` | 切项目复位 / 断点恢复 / 数据快照采集 / 进度条渲染 |
| `<class>_run.cpp` / `<class>_pipeline.cpp` | 业务流程推进 / 异步任务 / 停止取消 |
| `<class>_detail.cpp` / `<class>_render.cpp` | 详情渲染 / 列表项渲染 / 导出 |
| `<class>_review.cpp` / `<class>_insight.cpp` | 评审 / 洞察 / 学习库 |

**每个文件 3~8 个方法为宜**，避免拆得过碎。主文件留 3~6 个基础设施方法。

### Step 3 — 写主文件（瘦身）

- 保留：ctor、`setupUi()`、`setBusy()`、`resizeEvent()`、其他纯 UI 基础设施
- 顶部加分发注释块，说明其他方法在哪些文件
- include 块保留全量（不精简）

### Step 4 — 逐个写主题 .cpp

每个新文件结构：

```cpp
// ============================================================
// ClassName —— 该文件负责的主题一句话
// （批次N·大文件拆分，类定义不动，方法体原样迁移）
// ============================================================
#include "class_name.h"
// ... 原文件全量 include 块原样复制 ...

void ClassName::methodA() { ... }   // 原样迁移
void ClassName::methodB() { ... }
```

**关键**：方法体逐行复制，连注释、空行、缩进都保持一致。

### Step 5 — 核对功能覆盖清单

```bash
Grep -c "ClassName::" across all <class>*.cpp
```

- 统计 `ClassName::` 出现次数（含 connect 中的引用，需区分定义 vs 引用）
- 精确匹配方法定义：`^(?:void|bool|int|QString|...)\s+ClassName::`
- **必须等于**头文件中声明的方法数 N
- 不能有重复定义（linker 会报 duplicate symbol，但提前 grep 更快）

### Step 6 — 更新 CMakeLists.txt

在原文件条目后追加新文件：

```cmake
src/ui/pages/class_name.cpp
src/ui/pages/class_name_snapshot.cpp
src/ui/pages/class_name_run.cpp
src/ui/pages/class_name.h
```

### Step 7 — 构建验证

```powershell
cmake --build <build-dir> --target <target> -j8
```

**必须**：
- 所有新 TU 编译通过（零 error 零 warning）
- 链接成功

若链接报 `cannot open output file ... Permission denied` → 目标 exe 正在运行被占用，结束进程后重链，**不是代码错误**。

### Step 8 — 提交

```bash
git add -A
git commit -m "refactor: <class> N→M 文件拆分（批次X）"
```

## 常见坑 & 对策

| 坑 | 表现 | 对策 |
|---|---|---|
| 漏 include | `未声明标识符` / `类型不完整` | 复制原文件全量 include 块；若仍缺，补该类型的直接头文件（不要靠传递包含） |
| 重复定义 | linker `multiple definition` | grep 确认每个方法只在一个 .cpp 有定义 |
| 占位实现 | 原文件无实现却写了空壳 | 删除占位，先定位真实实现位置 |
| 编码问题 | C4819 / 不可见字符 | 视为信号而非根因，定位具体行，最小范围替换；新文件用 UTF-8 |
| 链接权限 | `Permission denied` | 结束运行中的目标程序进程后重链 |
| MOC | 拆后信号槽找不到 | 类定义不动 + CMakeLists 包含所有 .cpp，AUTOMOC 自动处理，无需额外操作 |

## 检验清单（提交前必过）

- [ ] 头文件零改动（`git diff <class>.h` 为空）
- [ ] 方法定义总数 = 头文件声明数（grep 核对）
- [ ] 无重复定义
- [ ] 每个新 .cpp 带全量 include 块
- [ ] 方法体逐行原样（无逻辑改动）
- [ ] CMakeLists 已更新
- [ ] 编译 + 链接零错误
- [ ] git 已提交

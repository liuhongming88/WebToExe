# WebToExe-Skill · 打地鼠小游戏（测试技能）

一个用于验证 **WebToExe 技能市场（Gitee 一键安装）** 全链路的官方测试技能。
安装后，它会指导网页 AI 生成一个纯 Win32 API 的 3×3 打地鼠小游戏，
最终由平台编译成可直接运行的 Windows exe。

## 技能信息

| 项 | 值 |
|---|---|
| 技能 ID | `gitee_test_hitmouse` |
| 显示名称 | 打地鼠小游戏（Gitee 测试） |
| 版本 | v1.0.0 |
| 语言 / 编译链 | C++ / MinGW-w64 (g++ 13.2.0) |
| 产物类型 | Windows 桌面 exe（单文件，无控制台黑框） |

## 仓库结构

```
.
├── manifest.json   # 技能清单（id / name / version / language）
├── prompt.md       # 技能本体：注入给网页 AI 的系统约束
└── README.md       # 仓库说明（仅用于展示，不会被安装）
```

> 平台安装时只读取根目录的 `prompt.md` 与 `manifest.json`；
> 若仓库只提供 `prompt.md`，平台会按仓库名自动合成清单（去掉 `-master` / `-main` 后缀）。

## 安装方式

**方式一：软件内一键安装（推荐）**

1. 打开 WebToExe → 左侧图标栏 🧩（或顶栏技能下拉底部的「➕ 发现技能」）
2. 搜索关键词 `WebToExe-Skill`
3. 找到本仓库，点击「安装」

**方式二：手动部署**

把 `prompt.md` 与 `manifest.json` 放进技能目录：

```
%APPDATA%\WebToExe\skills\gitee_test_hitmouse\
```

重启软件后即可在技能下拉框中选择。

## 这个技能会生成什么

一个 Win32 打地鼠游戏：

- 3×3 九宫格，地鼠随机冒头（SetTimer 驱动，约 1 秒一个周期）
- 左键点击命中加 1 分，30 秒倒计时结束显示总分
- 纯色圆角矩形绘制，无任何图片素材依赖
- 大字体、鲜明配色、可正常关闭窗口

## 版本记录

- **v1.0.0**（2026-11-05）：首个版本，用于 Gitee 安装链路端到端验证。

## 许可

MIT

---
name: poster-design-expert-skill
display_name: 海报设计助手
display_name_en: Poster Design Skill
description: >
  能力说明: Produce one-page graphic deliverables — posters, covers, flyers, invitations and social-media images, from design brief to layout and export.
  触发说明: TRIGGER when the user asks to 做一张海报 / 海报设计 / 封面 / 宣传单 / 邀请函 / 请柬 / 朋友圈配图 / 公众号封面 / 社交媒体配图 / 宣传物料 / 竖版海报 / 排版设计 / 一页设计 / 活动海报 / 新品发布海报 / 促销海报, or says "make a poster", "design a flyer", "cover design", "invitation card", "social media graphic", "event poster", "promo flyer".
  排除说明: DO NOT TRIGGER when the user wants pure copywriting, video production, code development, or only wants to edit an already-finished design file.
description_zh: "一页式平面设计交付：海报、封面、宣传单、邀请函、社交配图——从需求到排版导出一次完成。"
description_en: "One-page graphic delivery: posters, covers, flyers, invitations, social images — from brief to layout to export."
category: creative-collaboration
version: 1.0.0
author: 赛博驴
---

# 海报设计助手

> 本文件是技能的唯一入口。保持正文精简，细节下沉 `references/`。

## 目标与适用场景

**目标**：把一句话设计需求变成可发布的**一页成稿**。流程固定四步：收需求（主题/尺寸/风格/必含信息）→ 选尺寸与版式骨架 → 排版（文字层级+图元素）→ 按渠道导出交付。

**适用场景**：

| 场景 | 用户会怎么说 | 本技能做什么 |
|---|---|---|
| 新品发布/活动海报 | "为下周的新品发布会做一张竖版手机海报，喜庆风格，突出时间和地点" | 定 1080×1920 画布，排主视觉+时间地点，导出 PNG |
| 公众号封面 | "做一张公众号封面图，简洁高级感，带主标题和副标题" | 定 900×500，标题分级排版，导出 JPG/PNG |
| 促销宣传单 | "做一张促销宣传单，突出折扣和活动时间，适合发朋友圈" | 方形 1080×1080，价格信息层级突出，导出分享图 |
| 邀请函/请柬 | "做一张婚礼请柬/活动邀请函" | 请柬版式骨架，二维码+时间地点，导出 PDF（打印）或 PNG |

**不适用**：纯文案撰写（没有设计交付）、视频剪辑、多页画册、只改已完成设计稿里的一个字（那是微调，不是本技能的完整流程）。

## 输入与输出

### 输入

| 输入 | 必需 | 说明 |
|---|---|---|
| 设计需求描述 | 是 | 主题、用途、风格，口语即可 |
| 画布尺寸/发布渠道 | 否 | 缺省按渠道推断：朋友圈=方形/竖版，公众号=900×500，打印=A4 300dpi |
| 必含文字信息 | 否 | 时间、地点、价格、联系方式等；缺失时主动追问，不编造 |

### 输出

```
成品图：PNG / JPG（线上发布）/ PDF（含出血与裁剪标记，打印）/ SVG（矢量）
+ 一段说明：尺寸、字号层级、配色理由
+ 可选：1–3 个配色/版式变体
```

## 核心功能逻辑

| 判定条件 | 走哪条路径 | 说明 |
|---|---|---|
| 需求缺主题/尺寸/风格任一关键项 | 先追问再开工 | 不猜需求 |
| 发布渠道=打印/线下 | PDF 路径 | 开出血位与裁剪标记，关键文字离裁切线 ≥5mm |
| 发布渠道=社媒/线上 | PNG/JPG 路径 | 按平台尺寸导出，可一键改尺寸多发 |
| 需要动效/动态海报 | 动态路径 | 27 种进入退出动画 + 12 种强调 + 16 种转场，导出 MP4/WebM/GIF |
| 系列物料（主视觉+衍生） | 先建品牌套件 | 企业色/字体/Logo 统一后再开工 |

## 关键实现步骤

### 步骤 1 · 收需求

问清四要素：场景（干嘛用）、渠道（发哪/尺寸）、风格（喜庆/简约/高级）、必含信息（时间地点价格联系方式）。缺关键项就问，不编造事实信息。

### 步骤 2 · 定尺寸选骨架

按渠道定画布（竖版手机 1080×1920 / 方形 1080×1080 / 公众号 900×500 / A4 打印 2480×3508）；从 10 类 starter 版式骨架（巡演海报、活动 story、促销帖、开业传单、婚礼请柬、视频封面、语录帖、名片等）选最接近的起手。细节查 `@references/01-layout-and-text.md`。

### 步骤 3 · 排版

搭网格 → 放标题（主标题 ≥ 副标题 1.5 倍）→ 配图配元素（形状/图标/二维码/照片）→ 加细节（分隔线、落款）。文字与图片规则查 `@references/01-layout-and-text.md` 与 `@references/02-images-and-elements.md`。

### 步骤 4 · 导出交付

按渠道选格式导出（见 `@references/03-export-and-collab.md`）；一次给 1–3 个配色/版式变体；附简短说明（尺寸、字号层级、配色理由）。

## 子资源使用

| 资源 | 何时读 | 内容 |
|---|---|---|
| `@references/01-layout-and-text.md` | 步骤 2–3 | 尺寸速查、网格对齐、文字层级、字体搭配、starter 骨架 |
| `@references/02-images-and-elements.md` | 步骤 3 | 形状线条箭头、图标贴纸、二维码、照片处理、图层管理 |
| `@references/03-export-and-collab.md` | 步骤 4 | 导出格式选择、打印出血、多尺寸适配、动效、协作与品牌套件 |
| `@templates/design-brief.tmpl` | 步骤 1 | 需求四要素收集模板 |

## 注意事项

1. 不编造时间、地点、价格、联系方式等事实信息，缺失必须追问。
2. 一张海报最多 2 种字体、3 种主色、5 类装饰元素——超了就砍。
3. 商用发布前提醒用户确认图片与字体授权。
4. 屏幕与印刷有色差，重要印刷物料提醒用户打样。
5. 本技能只做一页设计交付：多页画册、长视频、纯文案不在范围内，超范围时明确说明。

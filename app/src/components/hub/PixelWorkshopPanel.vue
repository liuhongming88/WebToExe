<template>
  <div class="pw">
    <div class="pw-head">
      <div class="pw-title-wrap">
        <div class="pw-title"><span class="pw-ico" aria-hidden="true">🎨</span>像素工坊</div>
        <div class="pw-sub">本地图像处理与像素级拆解板块；先在扩展中心落地独立入口，下一阶段再接统一资产、参考图回注和 Agent 工具。</div>
      </div>
      <span class="pw-status">本地骨架 · 适配器待接入</span>
    </div>

    <div class="pw-notice">
      当前页面只完成 Tab 挂载与能力边界展示：尚未调用本地脚本，未外发图片，也未登记 Agent 可直接调用的工具。这里不能被当作已经可用的修图或设计稿拆层工具。
    </div>

    <div class="pw-grid">
      <section v-for="group in groups" :key="group.title" class="pw-card">
        <div class="pw-card-title">{{ group.title }}</div>
        <ul class="pw-list">
          <li v-for="item in group.items" :key="item">{{ item }}</li>
        </ul>
      </section>
    </div>

    <section class="pw-card pw-boundary">
      <div class="pw-card-title">本期明确边界</div>
      <ul class="pw-list">
        <li>像素级拆解仅指图像素阵列 / NPY 往返还原与差异校验，不是设计稿语义拆层。</li>
        <li>暂不承诺背景抠除、文字图形分离、PSD/AI/CDR/SVG/PPTX 导出、人脸精修、物体擦除、降噪或 AI 超分。</li>
        <li>识图、目标定位、参考图复刻等可能外发的能力默认关闭；后续接入时必须单独确认，并在资产元数据里标记 egress。</li>
      </ul>
    </section>

    <div class="pw-foot">
      规划资产目录：<code>assets/pixel-workshop/任务ID/source · outputs · arrays · lineage.json</code>
    </div>
  </div>
</template>

<script setup lang="ts">
interface PixelGroup {
  title: string;
  items: string[];
}

const groups: PixelGroup[] = [
  {
    title: "本地可承接能力",
    items: [
      "按像素框裁切",
      "离线调色 / 自动色阶 / 饱和 / 锐化",
      "轻度去模糊与基础美化",
      "主色提取与色板占比",
      "双图逐像素差异 / 热图",
      "像素阵列拆解、NPY 保存、还原比对",
    ],
  },
  {
    title: "参考图互通来源",
    items: [
      "拖拽到输入框的待发送图片",
      "剪贴板截图与待分析图",
      "开发工具岛分析目标",
      "网页截图 / 已上传附件",
      "产物目录中的图片",
    ],
  },
  {
    title: "下一阶段 Agent 工具",
    items: [
      "pixel_list_assets",
      "pixel_add_path",
      "pixel_decompose",
      "pixel_crop",
      "pixel_palette",
      "pixel_diff",
      "pixel_push_reference",
    ],
  },
];
</script>

<style scoped>
.pw {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--text-main);
}

.pw-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}

.pw-title-wrap {
  min-width: 0;
}

.pw-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 700;
}

.pw-ico {
  font-size: 18px;
  line-height: 1;
}

.pw-sub {
  margin-top: 4px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

.pw-status {
  flex: none;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid rgba(217, 119, 6, 0.45);
  background: rgba(217, 119, 6, 0.12);
  color: #d97706;
  font-size: 10.5px;
  white-space: nowrap;
}

.pw-notice {
  padding: 10px 12px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-panel);
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--text-muted);
}

.pw-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 10px;
}

.pw-card {
  padding: 11px 12px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--bg-panel);
}

.pw-card-title {
  font-size: 12.5px;
  font-weight: 700;
  margin-bottom: 8px;
}

.pw-list {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
}

.pw-boundary {
  border-color: rgba(229, 72, 77, 0.32);
}

.pw-boundary .pw-list {
  color: #d6a6aa;
}

.pw-foot {
  font-size: 11px;
  color: var(--text-muted);
}

.pw-foot code {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--bg-elevated);
}

@media (max-width: 900px) {
  .pw-grid {
    grid-template-columns: 1fr;
  }
}
</style>

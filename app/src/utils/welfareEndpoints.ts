// 🎁 免费额度大模型平台 ↔ API 端点映射（与 Token 福利 tab 打通）
//
// 数据源：Token 福利（tokenWelfare store / 后端 welfare.rs）的福利清单平台 + 已知免费额度平台。
// 用途：ApiManualConfig 的「自动调用免费额度大模型」判定 isFreeTier ——
//       免费额度大模型 = 本清单里的平台 + 真实 Key（非本地、非占位）。
// 注意：本模块是**共享判定源**，tokenWelfare 与 ApiManualConfig 都引用它，保证「免费额度」口径一致。

/** 福利清单平台的 API base（OpenAI 兼容 /v1 根地址）。id 与 WelfareCampaign.id 对齐。 */
export const WELFARE_API_BASE: Record<string, string> = {
  siliconflow: "https://api.siliconflow.cn/v1",
  bigmodel: "https://open.bigmodel.cn/api/paas/v4",
  deepseek: "https://api.deepseek.com/v1",
  moonshot: "https://api.moonshot.cn/v1",
  bailian: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  volcengine: "https://ark.cn-beijing.volces.com/api/v3",
  qianfan: "https://qianfan.baidubce.com/v2",
  hunyuan: "https://api.hunyuan.cloud.tencent.com/v1",
};

/** 额外免费额度大模型（不在福利清单但真实免费/赠送额度，如 Sensenova）。id 与 provider.id 对齐。 */
export const EXTRA_FREE_TIER: Record<string, string> = {
  // 商汤 Sensenova：平台「自定义平台」免费额度（pricing=0，支持 tools/reasoning）
  custom: "https://token.sensenova.cn/v1",
  sensenova: "https://token.sensenova.cn/v1",
};

/** 免费额度大模型平台 → API base（福利清单 + 额外），供 isFreeTier 前缀匹配 */
export const FREE_TIER_ENDPOINTS: Record<string, string> = {
  ...WELFARE_API_BASE,
  ...EXTRA_FREE_TIER,
};

/** 归一化：去尾部斜杠，用于前缀匹配 */
function norm(u: string): string {
  return String(u ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * 判定是否免费额度大模型：非本地网关 + 有真实 Key（非占位）+ baseUrl 匹配免费额度平台端点。
 * 与 Token 福利 tab 打通——免费额度平台口径以 FREE_TIER_ENDPOINTS 为准。
 */
export function isFreeTierProvider(p: { baseUrl?: string; apiKey?: string; id?: string }): boolean {
  const b = norm(p.baseUrl ?? "");
  if (!b || /127\.0\.0\.1|localhost/.test(b)) return false; // 本地免费网关不算
  const key = String(p.apiKey ?? "").trim();
  if (!key || key === "sk-not-needed" || key === "sk-free") return false; // 无真实 Key
  // id 直接命中（如 custom/sensenova/siliconflow）或 baseUrl 前缀命中福利平台端点
  if (p.id && FREE_TIER_ENDPOINTS[p.id]) return true;
  return Object.values(FREE_TIER_ENDPOINTS).some((ep) => b === norm(ep) || b.startsWith(norm(ep)));
}

/** 从候选 provider 列表挑第一个免费额度大模型（与福利 tab 同口径） */
export function pickFreeTierProvider<T extends { baseUrl?: string; apiKey?: string; id?: string }>(
  providers: T[],
): T | null {
  return providers.find(isFreeTierProvider) ?? null;
}

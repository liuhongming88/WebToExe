// 📡 Token 雷达（V8.1 隐藏彩蛋）接线契约测试。
//
// 为什么不 mount 组件：radar 链路横跨 Rust 命令 / invoke / pinia store / 面板按钮四层，
// mount 要 mock 掉网关与 @tauri-apps/api 整个后端；用源码契约守住
// 「谁把 welfare_radar 拆了 / 谁把按钮改回 sync / 谁把白名单塞进 AIHOT」这类事故就够了。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const WELFARE = "../src-tauri/src/commands/welfare.rs";
const LIB = "../src-tauri/src/lib.rs";
const INVOKE = "../src/api/modules/welfare.ts";
const API_TYPES = "../src/api/types.ts";
const STORE = "../src/stores/tokenWelfare.ts";
const PANEL = "../src/components/hub/TokenWelfarePanel.vue";

describe("Token 雷达 · 后端白名单与安全红线", () => {
  it("雷达源白名单硬编码，绝不抓 AIHOT（命令不收 URL 参数）", () => {
    const src = read(WELFARE);
    // 只存在白名单常量，无任何「从用户输入取 URL」的入口
    expect(src).toContain("const RADAR_SOURCES");
    expect(src).toMatch(/RADAR_SOURCES: &\[\(&str, &str\)\]/);
    expect(src).not.toMatch(/fn welfare_radar\([^)]*url/);
    // Tier2 目标 = 2 个服务端渲染官方页（正则必命中，确定性闭环）
    expect(src).toContain("https://siliconflow.cn/pricing");
    expect(src).toContain("api-docs.deepseek.com");
    // 红线：白名单里不允许出现 AIHOT 域名/链接（注释里提及「不抓 AIHOT」是安全声明，不算违规）
    const lower = src.toLowerCase();
    expect(lower).not.toMatch(/aihot\.(com|cn|net)/);
    expect(lower).not.toMatch(/https?:\/\/[^\s"']*aihot/);
  });

  it("雷达节流 300s + 不污染卡面（0 条不动内置数据）", () => {
    const src = read(WELFARE);
    expect(src).toContain("RADAR_MIN_INTERVAL_SECS: i64 = 300");
    expect(src).toContain("rate_limited");
    // 解析失败只记 error，绝不把假数据写回 campaigns
    expect(src).toContain("parse_radar_json_counted(content).map_err");
    expect(src).toMatch(/fn apply_radar_to_campaigns/);
  });
});

describe("Token 雷达 · 本地 LLM 提取链路", () => {
  it("走本地免 Key 网关（model=auto + Bearer 动态 token + 严格 JSON Prompt）", () => {
    const src = read(WELFARE);
    const at = src.indexOf("async fn llm_extract_items_on");
    expect(at, "找不到 llm_extract_items_on").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 3000);
    expect(fn).toContain("/v1/chat/completions");
    expect(fn).toContain('"model": "auto"');
    expect(fn).toContain("bearer_auth");
    expect(fn).toContain("你是一个福利爬虫");
    // 四字段提取意图必须写死在 Prompt 里
    expect(fn).toContain("免费额度");
    expect(fn).toContain("领取条件");
    expect(fn).toContain("活动链接");
    expect(fn).toContain("platform");
    expect(fn).toContain("freeQuota");
    expect(fn).toContain("activityLink");
  });

  it("LLM 输出容错解析：去围栏 / 解包装 / 支持 snake 与中文键", () => {
    const src = read(WELFARE);
    expect(src).toContain("fn parse_radar_json");
    expect(src).toContain("fn parse_radar_json_counted");
    expect(src).toContain("fn extract_array");
    expect(src).toContain("fn radar_item_from_value");
    expect(src).toContain("fn pick_str");
    expect(src).toContain("freeQuota");
    expect(src).toContain("free_quota");
    expect(src).toContain("免费额度");
  });
});

describe("Token 雷达 · 三级降级（刘总保底策略）", () => {
  it("Tier2 正则优先：extract_by_regex / regex_quota / regex_deadline + 5s 超时红线", () => {
    const src = read(WELFARE);
    expect(src).toContain("fn extract_by_regex");
    expect(src).toContain("fn regex_quota");
    expect(src).toContain("fn regex_deadline");
    expect(src).toContain("RADAR_FETCH_TIMEOUT_SECS: u64 = 5");
    expect(src).toContain("pub stage: String");
    expect(src).toContain("pub timeout: bool");
    expect(src).toContain("pub filtered: usize");
    // scan_one_source：先跑 Tier2 正则，未命中才降级 Scrapling + LLM；全败静默 skipped
    const at = src.indexOf("async fn scan_one_source");
    expect(at, "找不到 scan_one_source").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 4600);
    expect(fn).toContain("extract_by_regex");
    expect(fn).toContain("fetch_via_scrapling");
    expect(fn).toContain("llm_extract_items");
    expect(fn).toContain('"regex"');
    expect(fn).toContain('"skipped"');
  });

  it("验收指标 fetched/filtered/timeout 透传 + 前端 Log 文案（成功/超时）", () => {
    const dto = read(API_TYPES);
    expect(dto).toContain("fetched: number;");
    expect(dto).toContain("filtered: number;");
    expect(dto).toContain("timeout: boolean;");
    // 后端聚合三指标
    const src = read(WELFARE);
    expect(src).toContain("let fetched = items.len()");
    expect(src).toContain("let filtered = sources.iter().map(|s| s.filtered).sum");
    expect(src).toContain("let timeout = sources.iter().any(|s| s.timeout)");
    // 前端 Log 文案
    const store = read(STORE);
    const at = store.indexOf("async radar()");
    const fn = store.slice(at, at + 3000);
    expect(fn).toContain("成功获取");
    expect(fn).toContain("已过滤");
    expect(fn).toContain("网络超时，已使用本地数据");
  });
});

describe("Token 雷达 · 活动追加与提示", () => {
  it("白名单覆盖 7 家大厂官方页（新增智谱/千帆/混元/火山/MiniMax）", () => {
    const src = read(WELFARE);
    for (const url of [
      "open.bigmodel.cn",
      "qianfan.cloud.baidu.com",
      "cloud.tencent.com/product/hunyuan",
      "volcengine.com/product/ark",
      "platform.minimaxi.com",
    ]) {
      expect(src).toContain(url);
    }
  });

  it("扫描结果与历史条目「追加式合并」，不是覆盖", () => {
    const src = read(WELFARE);
    expect(src).toContain("let prev_items = read_radar_store().items");
    expect(src).toContain("merged_items.push(it)");
    // 落盘与回填都用合并后的列表
    expect(src).toContain("items: merged_items.clone()");
    expect(src).toContain("apply_radar_to_campaigns(base, &merged_items)");
  });

  it("新活动生成稳定且唯一的 id（平台词 + 链接哈希）", () => {
    const src = read(WELFARE);
    expect(src).toContain("let link_hash = link");
    expect(src).toContain('"radar-{}-{:05}"');
    // apply_radar 内部不允许再用「已有 radar- 卡」全局阻断
    const at = src.indexOf("fn apply_radar_to_campaigns");
    const applyFn = src.slice(at, at + 3600);
    expect(applyFn).not.toContain('c.id.starts_with("radar-")');
  });

  it("Scrapling 不可用时退回静态正文继续走 Tier3 LLM", () => {
    const src = read(WELFARE);
    expect(src).toContain("退回静态正文继续走 Tier3");
  });

  it("前端记录 newCampaignIds 并支持查看后清除标记", () => {
    const src = read(STORE);
    expect(src).toContain("newCampaignIds: [] as string[]");
    expect(src).toContain("newCampaignIds = this.campaigns");
    expect(src).toContain("markSeen(id: string)");
  });

  it("面板只显示新活动信息标记，不使用盲盒或翻卡动效", () => {
    const src = read(PANEL);
    expect(src).toContain("新发现");
    expect(src).toContain("is-new");
    expect(src).toContain("store.markSeen(c.id)");
    expect(src).not.toMatch(/tw-new-in|盲盒|翻卡|翻转/);
  });
});

describe("Token 雷达 · 命令注册与落盘", () => {
  it("welfare_radar 已注册进 Tauri invoke_handler", () => {
    expect(read(LIB)).toContain("commands::welfare::welfare_radar");
  });

  it("落盘 free_tokens.json + welfare_load 合并雷达数据", () => {
    const src = read(WELFARE);
    expect(src).toContain("free_tokens.json");
    expect(src).toContain("fn write_radar_store");
    // welfare_load 走 apply_radar_to_campaigns（活动列表=内置+雷达覆盖）
    const loadAt = src.indexOf("pub fn welfare_load");
    const load = src.slice(loadAt, loadAt + 1200);
    expect(load).toContain("apply_radar_to_campaigns");
    expect(load).toContain("last_radar");
  });
});

describe("Token 雷达 · 前端接线", () => {
  it("invoke.ts 暴露 welfareRadar + WelfareRadarDto + WelfareLoadDto.lastRadar", () => {
    const src = read(INVOKE) + read(API_TYPES);
    expect(src).toContain('welfareRadar: () => invoke<WelfareRadarDto>("welfare_radar")');
    expect(src).toContain("interface WelfareRadarDto");
    expect(src).toContain("rateLimited");
    expect(src).toContain("retryAfterSecs");
    expect(src).toContain("lastRadar: number;");
  });

  it("store 有 radar() 动作：调 api.welfareRadar、合并 campaigns、记录 radarItems/radarAt", () => {
    const src = read(STORE);
    const at = src.indexOf("async radar()");
    expect(at, "store 里没有 radar()").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 2000);
    expect(fn).toContain("api.welfareRadar()");
    expect(fn).toContain("this.campaigns = r.campaigns");
    expect(fn).toContain("this.radarItems = r.items");
    expect(fn).toContain("this.radarAt = r.lastRadar");
    expect(fn).toContain("rateLimited");
    // 状态必须有 radarScanning / radarAt / radarItems
    expect(src).toContain("radarScanning:");
    expect(src).toContain("radarAt:");
    expect(src).toContain("radarItems:");
  });

  it("面板【抓取并核实福利】按钮走 radar（不是旧 sync），并保留次级【核实活动】", () => {
    const src = read(PANEL);
    // 主按钮触发 radar
    const at = src.indexOf("async function refresh()");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 200)).toContain("store.radar()");
    // 次级保留 sync（原并发 HTTP 核实）
    expect(src).toContain("async function verifyAll()");
    expect(src.slice(src.indexOf("async function verifyAll()"), src.indexOf("async function verifyAll()") + 200)).toContain("store.sync()");
    // 按钮标签与雷达提示
    expect(src).toContain("抓取并核实福利");
    expect(src).toContain("tw-radar");
    expect(src).toContain("radarAgo");
  });
});

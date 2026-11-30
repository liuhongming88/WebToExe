// @vitest-environment jsdom
// 全局设置 API 链路 · 统一按 BrainConfig 判当前激活网关通道：
// 开发者 chip / askSwitchToApi 不再因「顶层字段为空」误判免费池。
import { describe, expect, it } from "vitest";
import { resolveBrainGateway, sanitizeProductName } from "../src/stores/devmodePure";

const FREE = "http://127.0.0.1:8787/v1";
const API_BASE = "https://api.deepseek.com/v1";
const API_KEY = "sk-abc123";

function prov(id: string, baseUrl: string, apiKey: string, model = "deepseek-chat") {
  return { id, baseUrl, apiKey, model };
}

describe("resolveBrainGateway · 统一按 BrainConfig 判 API 链路", () => {
  it("全局 API 直连（指定通道 + key）→ apiEnabled 且读真实通道", () => {
    const r = resolveBrainGateway({
      engine: "api",
      activeProviderId: "my-ds",
      providers: [prov("my-ds", API_BASE, API_KEY)],
    });
    expect(r.apiEnabled).toBe(true);
    expect(r.baseUrl).toBe(API_BASE);
    expect(r.apiKey).toBe(API_KEY);
  });

  it("全局 API 自动择优（auto + 多条带 key）→ 取第一条带 key 作代表，apiEnabled", () => {
    const r = resolveBrainGateway({
      engine: "api",
      activeProviderId: "auto",
      baseUrl: "",
      model: "auto",
      apiKey: "",
      providers: [
        prov("a", API_BASE, API_KEY),
        prov("b", "https://api.moonshot.cn/v1", "sk-moon"),
      ],
    });
    expect(r.apiEnabled).toBe(true);
    expect(r.baseUrl).toBe(API_BASE);
    // 关键回归：顶层为空（auto）不再误判免费池
    expect(r.baseUrl).not.toBe(FREE);
  });

  it("全局免费模式（engine=rpa，无 key）→ 免费池", () => {
    const r = resolveBrainGateway({
      engine: "rpa",
      activeProviderId: "dsh",
      baseUrl: FREE,
      model: "auto",
      apiKey: "",
      providers: [],
    });
    expect(r.apiEnabled).toBe(false);
    expect(r.baseUrl).toBe(FREE);
  });

  it("开发者网关已填 key（active=dev-gateway）→ apiEnabled", () => {
    const r = resolveBrainGateway({
      engine: "api",
      activeProviderId: "dev-gateway",
      providers: [prov("dev-gateway", API_BASE, API_KEY)],
    });
    expect(r.apiEnabled).toBe(true);
    expect(r.apiKey).toBe(API_KEY);
  });

  it("开发者网关 free-pool 标记 → 免费池（不受全局残留 key 通道误导）", () => {
    // 用户把开发者 chip 切到免费池：active=dev-gateway 指向本机 8787 且无 key
    const r = resolveBrainGateway({
      engine: "api",
      activeProviderId: "dev-gateway",
      providers: [
        prov("dev-gateway", FREE, ""),
        // 全局仍残留一条带 key 的 API 通道——但它不是 active，不能被误当「正在用 API」
        prov("my-ds", API_BASE, API_KEY),
      ],
    });
    expect(r.apiEnabled).toBe(false);
    expect(r.baseUrl).toBe(FREE);
  });

  it("active 未命中任何 Provider 且顶层带 key（旧式单通道直连）→ apiEnabled", () => {
    const r = resolveBrainGateway({
      engine: "api",
      activeProviderId: "",
      baseUrl: API_BASE,
      model: "deepseek-chat",
      apiKey: API_KEY,
      providers: [],
    });
    expect(r.apiEnabled).toBe(true);
    expect(r.baseUrl).toBe(API_BASE);
  });

  it("null/缺省配置 → 免费池（不抛错）", () => {
    expect(resolveBrainGateway(null).apiEnabled).toBe(false);
    expect(resolveBrainGateway(undefined).baseUrl).toBe(FREE);
  });
});

describe("sanitizeProductName · 产物名听大脑对用户目的的理解", () => {
  it("副脑目标「3D迷宫」→ 产物名 3D迷宫（旧正则只认 .exe，提取不到）", () => {
    expect(sanitizeProductName("3D迷宫")).toBe("3D迷宫");
  });

  it("带包裹符号/空白 → 清洗", () => {
    expect(sanitizeProductName('「贪吃蛇」')).toBe("贪吃蛇");
    expect(sanitizeProductName("  snake  ")).toBe("snake");
  });

  it("路径/扩展名 → 取基名去扩展名（但 CREATE 侧会先拦路径，这里兜底）", () => {
    expect(sanitizeProductName("E:\\proj\\src\\main.cpp")).toBe("main");
    expect(sanitizeProductName("snake.exe")).toBe("snake");
  });

  it("空/纯标点 → 空（不产生垃圾名）", () => {
    expect(sanitizeProductName("")).toBe("");
    expect(sanitizeProductName("///")).toBe("");
    expect(sanitizeProductName("...")).toBe("");
  });

  it("超长 → 截断到 40", () => {
    const long = "超".repeat(60);
    expect(sanitizeProductName(long)).toBe("超".repeat(40));
  });
});

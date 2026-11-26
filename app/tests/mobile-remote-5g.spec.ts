// @vitest-environment jsdom
// 📱 手机遥控面板 · 4G/5G 远程接入契约测试。
// 核心断言：不开隧道时二维码走局域网 http/ws；开启隧道后二维码/APK 必须切到
// https/wss（tls=1、端口 443），关闭后回落局域网；失败时公网闸门必须回滚。
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const TUNNEL_HOST = "brave-cat-tries-again.trycloudflare.com";

const h = vi.hoisted(() => ({
  remoteAccessGet: vi.fn(async () => ({ allowRemote: false, gatewayPort: 8787 })),
  remoteAccessSet: vi.fn(async (allow: boolean) => ({ allowRemote: allow, updatedAt: 1, gatewayPort: 8787 })),
  remoteTunnelInfo: vi.fn(async () => null as null | { url: string; host: string; port: number; pairPage: string }),
  remoteTunnelStart: vi.fn(async () => ({
    url: `https://${TUNNEL_HOST}`,
    host: TUNNEL_HOST,
    port: 8787,
    pairPage: `http://127.0.0.1:8787/v1/multimodal?host=${TUNNEL_HOST}&tls=1`,
  })),
  remoteTunnelStop: vi.fn(async () => true),
  remoteProbe: vi.fn(async () => ({
    gatewayPort: 8787,
    lanIp: "192.168.1.8",
    tailscale: { installed: false, online: false, ip: null, dnsName: null, exe: null },
    cloudflared: true,
    recommend: "",
  })),
  proxyGatewayGet: vi.fn(async (url: string) => ({
    status: 200,
    body: JSON.stringify({
      token: "12345678",
      expiresAt: Math.floor(Date.now() / 1000) + 120,
      url: url.includes("tls=1")
        ? `https://${TUNNEL_HOST}/mobile/?pair=12345678`
        : "http://192.168.1.8:8787/mobile/?pair=12345678",
    }),
  })),
  buildMobileApk: vi.fn(async () => ({
    ok: true,
    apkPath: "C:/Users/x/Desktop/WebToExe手机遥控.apk",
    note: "已生成到桌面",
  })),
  revealLocalPath: vi.fn(async () => ({})),
}));

vi.mock("../src/api/invoke", () => {
  const generic = () => vi.fn(async () => ({}));
  const api = new Proxy(
    {
      remoteAccessGet: h.remoteAccessGet,
      remoteAccessSet: h.remoteAccessSet,
      remoteTunnelInfo: h.remoteTunnelInfo,
      remoteTunnelStart: h.remoteTunnelStart,
      remoteTunnelStop: h.remoteTunnelStop,
      remoteProbe: h.remoteProbe,
      proxyGatewayGet: h.proxyGatewayGet,
      buildMobileApk: h.buildMobileApk,
      revealLocalPath: h.revealLocalPath,
    } as Record<string, unknown>,
    { get: (t, k: string) => (k in t ? t[k] : generic()) },
  );
  return { api, errMsg: (e: unknown) => String(e) };
});

import MobileRemotePanel from "../src/components/common/MobileRemotePanel.vue";

function mountPanel() {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(MobileRemotePanel, { props: { embedded: true }, global: { plugins: [pinia] } });
}

function lastPairUrl(): string {
  const calls = h.proxyGatewayGet.mock.calls;
  return calls.length ? String(calls[calls.length - 1][0]) : "";
}

describe("手机遥控 · 4G/5G 远程接入", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.remoteTunnelInfo.mockResolvedValue(null);
    h.remoteAccessGet.mockResolvedValue({ allowRemote: false, gatewayPort: 8787 });
  });

  it("默认局域网模式：出现开启按钮，配对请求不带 tls", async () => {
    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.text()).toContain("开启 4G/5G 远程");
    expect(wrapper.text()).toContain("局域网");
    expect(lastPairUrl()).toContain("host=192.168.1.8");
    expect(lastPairUrl()).not.toContain("tls=1");
  });

  it("开启远程：先开公网闸门再拉隧道，二维码切到 https 域名 + tls=1", async () => {
    const wrapper = mountPanel();
    await flushPromises();

    const btn = wrapper.findAll("button").find((b) => b.text().includes("开启 4G/5G 远程"));
    expect(btn).toBeTruthy();
    await btn!.trigger("click");
    await flushPromises();

    expect(h.remoteAccessSet).toHaveBeenCalledWith(true);
    expect(h.remoteTunnelStart).toHaveBeenCalledTimes(1);
    expect(lastPairUrl()).toContain(`host=${TUNNEL_HOST}`);
    expect(lastPairUrl()).toContain("tls=1");
    expect(wrapper.text()).toContain("公网通道");
    expect(wrapper.text()).toContain(TUNNEL_HOST);
    expect(wrapper.text()).toContain("关闭远程");
  });

  it("隧道模式下 APK 必须烘 wss + 443 端口", async () => {
    const wrapper = mountPanel();
    await flushPromises();
    const startBtn = wrapper.findAll("button").find((b) => b.text().includes("开启 4G/5G 远程"));
    await startBtn!.trigger("click");
    await flushPromises();

    const apkBtn = wrapper.findAll("button").find((b) => b.text().includes("一键生成手机直连 APK"));
    await apkBtn!.trigger("click");
    await flushPromises();

    expect(h.buildMobileApk).toHaveBeenCalledWith(
      expect.objectContaining({ host: TUNNEL_HOST, port: 443, secure: true }),
    );
  });

  it("关闭远程：停隧道 + 关闸门，二维码回落局域网", async () => {
    const wrapper = mountPanel();
    await flushPromises();
    const startBtn = wrapper.findAll("button").find((b) => b.text().includes("开启 4G/5G 远程"));
    await startBtn!.trigger("click");
    await flushPromises();

    const stopBtn = wrapper.findAll("button").find((b) => b.text().includes("关闭远程"));
    await stopBtn!.trigger("click");
    await flushPromises();

    expect(h.remoteTunnelStop).toHaveBeenCalledTimes(1);
    expect(h.remoteAccessSet).toHaveBeenLastCalledWith(false);
    expect(lastPairUrl()).toContain("host=192.168.1.8");
    expect(lastPairUrl()).not.toContain("tls=1");
    expect(wrapper.text()).toContain("开启 4G/5G 远程");
  });

  it("隧道启动失败：回滚公网闸门，不把假状态留给用户", async () => {
    h.remoteTunnelStart.mockRejectedValueOnce(new Error("等待隧道地址超时"));
    const wrapper = mountPanel();
    await flushPromises();

    const startBtn = wrapper.findAll("button").find((b) => b.text().includes("开启 4G/5G 远程"));
    await startBtn!.trigger("click");
    await flushPromises();

    // 先开后关：失败时必须把闸门收回
    expect(h.remoteAccessSet).toHaveBeenNthCalledWith(1, true);
    expect(h.remoteAccessSet).toHaveBeenLastCalledWith(false);
    expect(wrapper.text()).toContain("等待隧道地址超时");
    expect(wrapper.text()).toContain("开启 4G/5G 远程");
  });

  it("面板重开且隧道仍在运行：直接复用隧道域名，不退化回局域网", async () => {
    h.remoteTunnelInfo.mockResolvedValue({
      url: `https://${TUNNEL_HOST}`,
      host: TUNNEL_HOST,
      port: 8787,
      pairPage: `http://127.0.0.1:8787/v1/multimodal?host=${TUNNEL_HOST}&tls=1`,
    });
    const wrapper = mountPanel();
    await flushPromises();

    expect(lastPairUrl()).toContain(`host=${TUNNEL_HOST}`);
    expect(lastPairUrl()).toContain("tls=1");
    expect(wrapper.text()).toContain("关闭远程");
    expect(wrapper.text()).toContain("公网通道");
  });
});

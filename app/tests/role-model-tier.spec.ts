// 角色 → 模型档位（P0）：category→模型链，只做最小可信的一步。
//
// 为什么是「档位」而不是「每家厂商一条链」：
//   现网只有一把可用 Key（Agnes）+ 本机免费池，拼 5 家厂商的 fallback 链只会更慢；
//   真正有调度差异的只有本机网关的 auto / fast 两档。所以规则是：
//   闲聊 / 检索（chat、research）→ fast；架构 / 界面 / 编码 / 桌面（architect、ui、code、os）→ auto。
//   私有 Key 直连（Agnes / 硅基流动）时角色参数**完全无效**，绝不偷换用户模型。
//
// 这条链断在哪一环都会静默失效（前端不传 role → 后端拿不到 → 档位永远 auto），
// 所以用源码契约锁住三处：toolLoop 传 role、IPC 带 role、Rust 侧只对 chat/research 降档。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

describe("角色 → 模型档位（P0）", () => {
  it("工具循环把当前角色透给模型通道", () => {
    const src = read("src/stores/toolLoop.ts");
    // 每轮 chat 调用必须带 opts.role 作为第 4 参
    expect(src).toContain("opts.role,");
    expect(src).toContain("api.chatWithTools(messages, tools, maxTokens, role)");
  });

  it("IPC 层 chatWithTools 传 role（缺省 null，不改变旧调用方行为）", () => {
    const src = read("src/api/modules/misc.ts");
    expect(src).toContain("role?: string");
    expect(src).toContain('role: role ?? null');
  });

  it("Rust 侧只对 chat / research 降档，编码与架构绝不被降档", () => {
    // 档位逻辑已迁到 brain/tools.rs，与 brain.rs 合并扫描（拆分不改对外契约）
    const src = read("src-tauri/src/brain.rs") + read("src-tauri/src/brain/tools.rs");
    expect(src).toContain("pub fn tier_for_role");
    expect(src).toContain('"chat" | "research" => Some("fast")');
    // 降档必须同时满足「本机内置网关」这个前提，否则私有网关会收到不认识的模型名
    expect(src).toContain("if is_builtin_gateway_url(&base)");
  });

  it("命令层把 role 一路透传到 brain::chat_with_tools", () => {
    const src = read("src-tauri/src/commands/brain.rs");
    expect(src).toContain("role: Option<String>");
    expect(src).toContain("role.as_deref()");
  });
});

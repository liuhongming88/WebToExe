# 任务卡：插件权限模型执行点落地
> 归属：**待主脑编排**（不在后端 4 任务内，建议单列）。
> 产出方：后端线（本轮），仅交付设计，不实施。
## 背景
契约 §2.1 声明了 `PluginPermissions`，但宿主加载不强制校验——形同虚设。两条硬伤：
1. 网关/Provider 宿主**不读 `permissions`**：exe 形态（Rust host）受约束，DSH 形态（DSH 进程内 import）裸奔。
2. `permissions.listen` 未定义：`network` 只管出站，一句 `listen: true` 能把网关开到 `0.0.0.0`。
## 交付物
1. **契约补字段** §2.1/§2.2/§2.3：
`listen?: { host?: string; port?: number | [number, number] }`
- `host` 默认 loopback，禁 `0.0.0.0` / `::` 除非显式声明 + 用户确认
- `port` 禁 0，<1024 需确认
- 缺省 = **拒绝监听**
- Rust 镜像：`ListenSpec { host: Option<String>, port: Option<PortSpec> }`，`PortSpec = Single(u16) | Range(u16, u16)`
2. **网关作为 provider 宿主的 3 个校验插入点**：
- manifest 加载校验：非法声明降级为拒绝
- 网关启动绑定：按 `listen` 决定监听地址，未声明只绑 loopback
- 运行时越权拦截：network / fs / spawn 未声明即默认拒绝
3. **`PLUGIN_PERMISSION_DENIED` 触发条件**：
- 插件声明但宿主拒绝（如 `host` 非 loopback 未授权）
- 执行未在白名单内的操作
## 验收
- 契约 TS + Rust 镜像 + 校验 + 错误码同步
- 单测：非法 `listen` 降级、越权回 `PLUGIN_PERMISSION_DENIED`
- 示例插件声明 `0.0.0.0` → 网关只绑 loopback
## 禁止触碰
- 插件种子 / 熔断（`68c31f0` 已定稿）
- 前端组件
- 看门狗逻辑

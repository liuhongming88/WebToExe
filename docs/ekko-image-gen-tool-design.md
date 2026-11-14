# Ekko image-gen → WebToExe generate_image 工具注册设计（Task #47）

> 目标：参考 Ekko `skills/image-gen`（SKILL.md + `scripts/studio-image-gen.mjs`）与对照实现
> `packages/skills/apikey-image-gen/SKILL.md`，在 WebToExe `toolRegistry` 注册 `generate_image` 工具，
> 后端对接图像 Provider（免 Key 网关新增 `/v1/images/generations` 或独立图像 Provider 插件）。
> 本设计基于对 image-gen 脚本（172 行）、apikey-image-gen SKILL.md（232 行）与
> `src-tauri/src/gateway/router.rs`（367 行，仅 LLM chat 无图像端点）的逐行核对。

---

## 0. 结论摘要（TL;DR）

1. **前端**：`toolRegistry.ts` 新增 `generate_image` ToolSpec，schema 对齐 Ekko `studio-image-gen.mjs` 的入参（`mode`/`prompt`/`size`/`n`/`model`/`image`/`output_path`/`timeout_ms`）。
2. **后端主路（推荐）**：**独立 Node 插件 `provider-image-gen`**（`type="provider"` + `runtime="node"`），经 `plugin_runtime.rs` JSON-RPC 调用 OpenAI 兼容图像端点。**不动网关**（网关是 LLM 专用，混入图像会污染免 Key 池语义）。
3. **后端次路（可选）**：网关 `router.rs` 新增 `POST /v1/images/generations` 路由 + `upstream.rs` 新增 `image_generate`，供已有 `SILICONFLOW_API_KEY` 用户直连硅基流动图像端点。**仅当确认免费图像端点存在才默认启用**。
4. **关键事实**：⚠️ 免 Key 网关**无免费图像模型**——`catalog.rs` 全是 chat LLM（kilo/pollinations/OVH/siliconflow），图像生成**需要独立 key 或已确认的免费图像端点**。设计中必须明示「图像 Provider 需单独配置」，不得假装免费可用。
5. **交付形态**：图像返回 **`output_paths` 落盘**（与 Ekko 契约一致：`output_verified:true`），前端用 Markdown 图片语法引用绝对路径。

---

## 1. 前端注册：toolRegistry.ts

新增 ToolSpec（对齐 `src/stores/toolRegistry.ts` 的 `ToolSpec` 结构）：

```ts
{
  id: 'generate_image',
  name: '生成图片',
  description: '通过配置的图像 Provider 生成/编辑图片（模式 text/image/edit）。',
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['text', 'image', 'edit'], default: 'text' },
      prompt: { type: 'string', description: '生成/编辑提示词' },
      image: { type: 'string', description: '参考图绝对路径（image/edit 模式必填）' },
      size: { type: 'string', default: '1024x1024', description: 'WIDTHxHEIGHT 或 auto' },
      n: { type: 'number', default: 1, min: 1, max: 10 },
      model: { type: 'string', description: '可选模型覆写（默认 Provider 模型）' },
      output_path: { type: 'string', description: '可选输出目录（缺省写 media/）' },
      timeout_ms: { type: 'number', default: 600000, max: 1800000 },
    },
    required: ['prompt'],
  },
}
```

**执行路径**：`executeTool('generate_image', args)` → 判断 `ask_user` 等系统工具分支之外，**路由到图像 Provider 插件**：

```ts
executeTool(tool, args) {
  ...
  if (tool.id === 'generate_image') {
    return api.callPluginMethod('provider-image-gen', 'generateImage', args)   // Tauri invoke → plugin_runtime
  }
}
```

> 无需改动 `executeTool` 骨架，仅新增一个 `tool.id === 'generate_image'` 分支 + 注册表项。

---

## 2. 后端主路：provider-image-gen 插件

### 2.1 plugin.json

```json
{
  "id": "provider-image-gen",
  "name": "图像生成 Provider",
  "version": "1.0.0",
  "type": "provider",
  "author": "WebToExeLhm",
  "description": "调用 OpenAI 兼容图像端点（/v1/images/generations）生成图片，产出 output_paths。",
  "entry": "index.mjs",
  "runtime": "node",
  "enabled": false,
  "hostMinVersion": "6.0.0",
  "methods": ["generateImage"],
  "permissions": {
    "data": { "read": true, "write": true },
    "network": { "http": true }
  }
}
```

### 2.2 index.mjs 核心逻辑（对齐 studio-image-gen.mjs 的契约）

```
POST {baseUrl}/v1/images/generations
  Authorization: Bearer <apiKey>
  { model, prompt, size, n, response_format:"b64_json" }

→ 解析 { data: [{ b64_json | url }] }
→ 逐张 base64 解码 → 写入 output_path 或 media/ 目录（guard_path 前缀校验）
→ 返回 { output_paths: [...], output_verified: true }
```

**关键约束**（移植自 Ekko 脚本，保证安全）：
1. **Provider 选择**：读插件 `data/provider.json`（`{ baseUrl, apiKeyEnv, model }`）——`apiKeyEnv` 指向环境变量（如 `IMAGE_API_KEY`），**插件绝不硬编码 key**。
2. **路径安全**：`output_path` 必须绝对路径，且经 `guard_path` 校验落在 `data/` 或用户 media 目录内——**防任意目录写**。
3. **验证**：写盘后 `existsSync` 校验全部输出，`missing_outputs` 非空即失败（对齐 Ekko `output_verified` 语义）。
4. **超时**：`timeout_ms` 默认 600000、上限 1800000，超时 `AbortController` 中止。
5. **错误码**：`missing_image_provider`（未配置 provider.json）/`provider_http_<status>`（上游 401/403/429 等，透传不降级）。

### 2.3 与网关的关系（明确边界）

- **网关 `router.rs` 保持不动**——它是 LLM 免 Key 池，混入图像模型会污染 `auto/fast` 语义（auto 会去试图像端点当 chat，必然失败进冷宫）。
- 图像 Provider **独立成插件**，与 LLM 网关解耦：用户配自己的 key → 插件直连；免 Key 用户若拿到免费图像端点 → 同样走插件（插件只认 `baseUrl`+`apiKey`，不关心来源）。
- 这符合 WebToExe「Provider 插件」既有模式（`provider-ollama`/`provider-dsh-free` 同构）。

---

## 3. 后端次路（可选）：网关 /v1/images/generations

若确需复用网关（例如把图像端点也纳入免 Key 池）：

- `router.rs` 新增 `.route("/v1/images/generations", post(image_generations))`。
- `upstream.rs` 新增 `image_generate(entry, body, api_key)`——非流式，`response_format:"b64_json"` 收集后返回 JSON。
- `catalog.rs` 新增 `IMAGE_POOL`（`modality:"image"` 字段），仅登记**已确认免费**的图像模型。

**但**：⚠️ 截至本设计，`catalog.rs` 无图像模型，且硅基流动/智谱免费图像端点**需实测确认**（用户偏好真实数据，不照搬文档）。**在未实测确认前，此路不默认启用**，仅在 `IMAGE_POOL` 有真实条目后开放。

---

## 4. 免费图像模型现状（需实测，非本设计结论）

| 来源 | 候选模型 | 免费性 | 备注 |
|---|---|---|---|
| 硅基流动 | `Kwai-Kolors/Kolors` 等 | ⚠️ 需实测 | OpenAI 兼容 `/v1/images/generations`，需 `SILICONFLOW_API_KEY` |
| 智谱 ZPAIGLM | `cogview-3-flash` | ⚠️ 需实测 | `/api/paas/v4/images/generations`，需 ZHIPU key |
| 免 Key 网关池 | — | ❌ 无 | 全是 chat LLM，无图像端点 |

> **设计默认**：`provider-image-gen` 插件 `enabled:false`，用户配置 `data/provider.json` + `IMAGE_API_KEY` 后启用。免费图像端点经 `free-model-radar` 实测确认后再写入默认值。

---

## 5. 风险清单

| # | 风险 | 等级 | 缓解 |
|---|---|---|---|
| 1 | 免 Key 网关无免费图像模型，用户可能误以为免费可用 | 🔴 高 | `enabled:false` 默认 + 未配置返回 `missing_image_provider` 明确报错 |
| 2 | 输出路径任意写（越权） | 🟡 中 | `guard_path` 前缀校验，强制落 `data/`/media |
| 3 | API Key 硬编码泄露 | 🟡 中 | 只读环境变量 `IMAGE_API_KEY`，插件不落盘 key |
| 4 | 上游 401/403/429 被静默降级 | 🟡 中 | 透传状态码，不降级、不静默重试其它服务（对齐 Ekko 契约） |
| 5 | 图像体量大（单张 ~几 MB）内存压力 | 🟢 低 | `b64_json` 流式写盘，避免整图驻留；单张上限校验 |

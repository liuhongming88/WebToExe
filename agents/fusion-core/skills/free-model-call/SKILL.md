---
name: free-model-call
description: 调用本地免 Key 免费模型网关（127.0.0.1:8787/v1）生成文本、代码、总结、翻译等，省 本平台 积分。当用户说「用免费模型生成/总结/翻译/写代码」「省积分」「调用免费模型池」「别花钱调模型」时使用。零依赖 Node 脚本，实测免费池首字 0.9s~5s。
agent_created: true
---

# 免费模型调用（省积分）

把「要花积分的 LLM 文本生成」转发到本机免 Key 免费网关 `http://127.0.0.1:8787/v1`，
由 DSH 插件网关（`dsh-ai-swe-full/free-gateway.js`）或 WebToExe-Gateway exe 供电
（二者共用 8787、互为接管，任何时刻都只有一个在跑，调用方无感）。

## 何时使用

- 用户要生成/总结/翻译/写代码/出 JSON，但想省 本平台 积分。
- 用户明确提到「免费模型」「本地网关」「8787」「省积分」。
- 用户要跑一段不需要很强推理的批量文本处理（免费池足够）。

## 前置条件

- Node.js >= 18（脚本零依赖，只用内置 fetch；localhost 直连不走系统代理）。
- 网关在线：`node free-call.mjs health` 应输出 `OK 200`。
  - 不在线：打开 DeepSeek Harness（DSH 插件启动 free-gateway），或运行 WebToExe-Gateway exe。

## 用法

```bash
# 1) 看免费池有哪些模型（30 个，含识图）
node scripts/free-call.mjs list

# 2) 生成正文（默认模型 fast，最快）
node scripts/free-call.mjs chat --prompt "用一句话总结下面这段：..." --model fast

# 3) 带系统提示 + 需要更聪明/兜底用 auto（失败自动换模型）
node scripts/free-call.mjs chat --prompt "把这段翻译成英文" --system "你是资深译员" --model auto

# 4) 结构化输出（拿 usage / reasoning_content）
node scripts/free-call.mjs chat --prompt "1+1=?" --model fast --json

# 5) 流式输出（逐块打印正文）
node scripts/free-call.mjs chat --prompt "写一段关于 Docker 的简介" --model fast --stream

# 6) 从 stdin 喂提示词（长文本不走命令行参数）
echo "很长的内容..." | node scripts/free-call.mjs chat --model fast

# 自定义网关地址（默认读 FREE_GATEWAY_URL 或 http://127.0.0.1:8787/v1）
node scripts/free-call.mjs chat --prompt "..." --gateway http://127.0.0.1:8787/v1
```

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--model` | `fast` | `fast`(最快) / `auto`(自动兜底换模型) / 具体模型 id（见 list） |
| `--max-tokens` | `1024` | 建议 ≥512；免费池推理模型会吃 token 在思考上 |
| `--system` | 无 | 可选的 system 提示 |
| `--json` | 关 | 输出完整 OpenAI 响应 |
| `--stream` | 关 | 流式逐块打印正文 |
| `--gateway` | env/默认 | 覆盖网关地址 |
| `--timeout` | `120` 秒 | 单次请求超时 |
| `--retries` | `2` | 429/5xx/超时的重试次数 |

## 关键细节

- **推理模型吃 token**：`max_tokens` 太小正文会为空。脚本检测到网关的「max_tokens 太小」提示时，
  自动升到 2048 重试一次。建议客户端直接 `--max-tokens 512` 起步。
- **拆解/子任务用非推理模型**：`Meta-Llama-3_3-70B-Instruct` / `Mistral-Small-3.2-24B-Instruct-2506`
  （6.7s 直吐合法 JSON）；`Qwen3.5-397B-A17B` 会思考 1802 字正文 0 字。需要严格 JSON 时优先非推理模型。
- **失败兜底**：脚本重试后仍失败会输出明确错误 + 启动网关提示，并退出码 1。
- **作用边界**：本技能只替 本平台 省掉「它替你做的那段文本生成」的积分；
  本平台 自身 Agent 的规划/工具调用仍走腾讯云模型（那部分省不了）。

## 实测（本机 8787）

- `fast`：首字 0.90s，返回「两」（1+1 答对）。
- `auto`：首字 2.33s（低 max_tokens 时返回提示，建议 ≥512）。
- `fast --max-tokens 64`：首字 4.87s，正常返回。
- 免费池共 30 模型（Nemotron/Qwen/gpt-oss/Llama/Gemma/kilo-auto 等，含识图）。

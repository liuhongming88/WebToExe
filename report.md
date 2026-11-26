# WebToExeLhm 项目结构与代码规模 · 扫描报告

- 扫描根目录：`D:\WebToExe 工业级多智能体工作台`
- 扫描时间：2026-11-26 15:12:34
- 统计口径：真实 `os.walk` 遍历；行数 = 文件实际换行符计数（≤8MB 文本源码）
- 未计入目录：`.git`, `.trae`, `.workbuddy`, `node_modules`, `target`

## 一、总体规模

| 指标 | 数值 |
| --- | --- |
| 文件总数 | 1,374 |
| 总体积 | 430.40 MB |
| 源码文件数 | 692 |
| 源码总行数 | 282,880 |
| 源码总体积 | 16.74 MB |
| 语言种类 | 11 |
| 顶层模块数 | 19 |
| 平均文件体积 | 320.8 KB |

## 二、语言分布

| 语言 | 文件数 | 行数 | 体积 | 行占比 |
| --- | ---: | ---: | ---: | ---: |
| Rust | 135 | 95,013 | 3.75 MB | 33.6% |
| TypeScript | 374 | 81,954 | 3.34 MB | 29.0% |
| Vue | 78 | 36,319 | 1.32 MB | 12.8% |
| JSON/TOML | 172 | 24,875 | 12.31 MB | 8.8% |
| Markdown | 99 | 16,017 | 1006.5 KB | 5.7% |
| JavaScript | 42 | 12,436 | 7.18 MB | 4.4% |
| HTML | 21 | 7,594 | 375.5 KB | 2.7% |
| Python | 28 | 5,412 | 220.8 KB | 1.9% |
| CSS | 8 | 2,500 | 555.6 KB | 0.9% |
| C/C++ | 6 | 576 | 22.9 KB | 0.2% |
| Shell | 2 | 184 | 8.0 KB | 0.1% |
| 其他资源 | 124 | 0 | 334.06 MB | 0.0% |
| 图片/字体资源 | 285 | 0 | 66.30 MB | 0.0% |

## 三、顶层模块分布（按行数）

| 模块 | 文件数 | 行数 | 体积 |
| --- | ---: | ---: | ---: |
| `app` | 993 | 256,317 | 184.21 MB |
| `docs` | 168 | 16,099 | 60.98 MB |
| `(根目录)` | 80 | 3,149 | 122.59 MB |
| `像素工坊` | 89 | 2,518 | 12.54 MB |
| `安全审计_20261121` | 9 | 1,447 | 70.1 KB |
| `.wte-snapshots` | 4 | 824 | 30.3 KB |
| `WebToExeLhm-功能盘点报告` | 3 | 812 | 1.02 MB |
| `scripts` | 4 | 742 | 28.1 KB |
| `site` | 1 | 364 | 20.3 KB |
| `src` | 3 | 358 | 26.8 KB |
| `.github` | 2 | 147 | 5.3 KB |
| `.wte-backup` | 1 | 51 | 1.4 KB |
| `.wte` | 2 | 27 | 1.0 KB |
| `updater` | 2 | 23 | 1.9 KB |
| `dist` | 4 | 2 | 3.17 MB |

## 四、代码量最大的文件

| 文件 | 语言 | 行数 | 体积 |
| --- | --- | ---: | ---: |
| `app/dist/assets/index-cz4ldzwB.js` | JavaScript | 854 | 1.67 MB |
| `app/dist/assets/editor.api-AjAM7Jet.js` | JavaScript | 749 | 1.65 MB |
| `WebToExeLhm-功能盘点报告/_shared/js/echarts.min.js` | JavaScript | 45 | 1006.7 KB |
| `app/dist/assets/iconRegistry-Dw1Qznpt.js` | JavaScript | 176 | 990.6 KB |
| `app/src-tauri/src/brain.rs` | Rust | 8,918 | 393.5 KB |
| `app/dist/assets/index-DM2UfvMG.css` | CSS | 1 | 367.8 KB |
| `app/dist/mobile/html5-qrcode.min.js` | JavaScript | 1 | 366.6 KB |
| `app/public/mobile/html5-qrcode.min.js` | JavaScript | 1 | 366.6 KB |
| `app/src-tauri/resources/mobile/html5-qrcode.min.js` | JavaScript | 1 | 366.6 KB |
| `app/src/stores/agent.ts` | TypeScript | 6,433 | 317.1 KB |
| `app/dist/assets/editor.worker-N-Ie-zdG.js` | JavaScript | 30 | 269.2 KB |
| `app/src-tauri/src/commands/project.rs` | Rust | 5,985 | 245.2 KB |

## 五、结论

1. 工程共 **1,374** 个文件、**430.40 MB**，其中源码 692 个、**282,880** 行，属中大型客户端工程体量。
2. 主力语言 **Rust**：95,013 行（占 33.6%）、135 个文件，是维护主战场。
3. 次主力 **TypeScript**：81,954 行，与主力共同构成前后端分层。
4. 体量最大的顶层模块 `app`：256,317 行 / 184.21 MB。
5. 最大单文件 `app/dist/assets/index-cz4ldzwB.js`：854 行，超过 3000 行即属上帝类，是重构首选。

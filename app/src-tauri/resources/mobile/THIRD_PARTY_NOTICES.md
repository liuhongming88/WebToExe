# Third-Party Notices — 移动端 H5（`app/public/mobile/` → 打包复制到 `resources/mobile/`）

本目录随 WebToExeLhm（整体 AGPL-3.0）分发。下列两个 JavaScript 库是**第三方内容**，
以**压缩（vendored）形式内联**在本目录，**不在 `package.json` 依赖里**（属手动 vendored）。
按各自许可证要求，在此保留版权与许可声明。

> 本文件位于**源目录** `app/public/mobile/`。打包时 `sign-self-before-bundle.mjs` 会把本目录
> 整体复制到 `src-tauri/resources/mobile/` 随包分发，本声明随之进入安装包——因此把它放在源目录
> （而非会被 `fs.rmSync` 清空的 `resources/mobile/`）才能保证每次打包都带上归属。
> 压缩文件里原有的许可证头在压缩/内联过程中被剥离，本文件即补齐归属声明。
> 若日后改为通过 `package.json` + 打包器引入这两个库，可删除本文件（届时归属由 npm 依赖树自动满足）。

---

## 1. html5-qrcode.min.js — Apache-2.0

| 项 | 值 |
|---|---|
| 库 | html5-qrcode（HTML5 QR Code Scanner） |
| 内联文件 | `html5-qrcode.min.js` |
| 版权 | `Copyright [2020] [MINHAZ <minhazav@gmail.com>]`（作者 mebjas / Minhaz Nasir） |
| 许可证 | Apache License 2.0 |

上游出处：https://github.com/mebjas/html5-qrcode

Apache-2.0 §4 要求：再分发时须随附一份本许可证副本，并保留上游 NOTICE/归属声明。
本文件即作为该归属声明的保留处。Apache-2.0 全文见
https://www.apache.org/licenses/LICENSE-2.0

---

## 2. qrcode.min.js — MIT

| 项 | 值 |
|---|---|
| 库 | qrcode-generator |
| 内联文件 | `qrcode.min.js`（经 jsDelivr + Terser v5.37.0 压缩，源自 `qrcode-generator@1.4.4/qrcode.js`） |
| 版权 | `Copyright (c) 2009 Kazuhiko Arase` |
| 许可证 | MIT |

上游出处：https://github.com/kazuhikoarase/qrcode-generator

MIT 许可证全文（要求在任何副本中保留以下版权与许可声明）：

```
MIT License

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 整体说明

- WebToExeLhm 整体以 **AGPL-3.0** 分发（见仓库根 `LICENSE`）。
- 本目录内的第三方库（第 1、2 条）按其**各自许可证**分发，WebToExeLhm 的 AGPL-3.0
  **不覆盖、也不改变**这些第三方内容的许可条款。
- 新增 vendored 第三方文件到本目录时，**必须**在此补一条对应归属。
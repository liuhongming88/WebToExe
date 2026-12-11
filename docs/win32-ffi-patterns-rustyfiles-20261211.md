# Win32 FFI 正确姿势 —— 参考 rustyfiles 对照笔记（2026-12-11）

> 目的：沉淀「调用 Windows API 的正确姿势」，作为我们代码的**第二重对照**（第一重是 AGENTS.md §2.5「先查 MSDN」）。
> 背景：真机 12-11 我们因 `RegEnumValueW/RegEnumKeyExW` 的 `cchName` 语义误用（`name_len - 1`），把 `software_find`
> 弄成对任何软件都报「未安装」却毫无报错。修复 + 默认跑真机冒烟后，本笔记借 **rustyfiles**
> （gelenmedya/rustyfiles，5.9k★/2509 commit，MIT）已验证的 windows-rs 用法，固化同类坑的防再犯范式。
> 本笔记**只沉淀知识，不引入代码**（符合 AGENTS §7「只取功能、不接入仓库」）。

---

## 1. 长度/计数字段语义：先核对「含/不含终止 null」

| API | 字段 | 语义 | 我们踩的坑 |
|---|---|---|---|
| `RegEnumKeyExW` | `cchName` | 返回**不含**终止 null 的字符数 | `name_len - 1` 误用 → GUID 子键缺 `}` |
| `RegEnumValueW` | `cchName`（值名） | 返回**不含**终止 null 的字符数 | `name_len - 1` 误用 → `DisplayName`→`DisplayNam` |
| `RegQueryInfoKeyW` | `lpcchSubKeyMax` | **含**终止 null（缓冲上限含 null） | 与枚举的 `cchName` 不同，别混用 |
| `GetWindowTextW` / `GetClassNameW` | `nMaxCount` | **含**终止 null（缓冲容量含 null） | 传容量，别传长度 |

**规则**：凡有 `cchName`/`lpcchName`/`cbData`/`len`/`nMaxCount` 这类字段，**先查 MSDN 确认「含」还是「不含」**，禁止凭记忆 ±1 猜测。
区分两组：
- **返回实际长度**（不含 null）：`RegEnumKeyExW.cchName`、`RegEnumValueW.cchName` —— 切片用 `[..len]`。
- **缓冲容量**（含 null）：`RegQueryInfoKeyW.lpcchSubKeyMax`、`GetWindowTextW.nMaxCount` —— 传 `buf.len()`，不要 `len-1`。

我们修复后的对应实现：`app/src-tauri/src/commands/computer_use_os.rs` 的 `enum_reg_subkeys` / `exec_reg_read`（两处均用 `[..(name_len as usize)]`）。

---

## 2. 枚举循环正确姿势（文件枚举 / 注册表枚举同构）

rustyfiles `crates/rf-win/src/listing.rs`（MIT，行 89–113）展示的完整范式——**分批回调 + 可取消 + 句柄释放**，
与注册表枚举（`FindNextFileW`↔`RegEnumKeyExW`，`ERROR_NO_MORE_FILES`↔`ERROR_NO_MORE_ITEMS`，`FindClose`↔`RegCloseKey`）同构：

```rust
// rustyfiles crates/rf-win/src/listing.rs（MIT, gelenmedya/rustyfiles）
if unsafe { FindNextFileW(handle, &mut data) }.is_err() {
    let err = unsafe { GetLastError() };
    if err == ERROR_NO_MORE_FILES {
        break Ok(());            // ① 正常结束：ERROR_NO_MORE_* 是结束信号，不是错误
    }
    break Err(ListError::Os(err.0)); // ② 其他错误才真正失败
}
// ...
if batch.len() >= batch_size {    // ③ 分批：够一批就回调，绝不攒全量
    total += batch.len();
    on_batch(std::mem::replace(&mut batch, Vec::with_capacity(batch_size.min(4096)))); // 缓冲复用
    if cancelled() { break Err(ListError::Cancelled); } // ④ 可取消：每批检查一次
}
// ...
unsafe { let _ = FindClose(handle); } // ⑤ 任何路径都释放句柄（用后即关）
```

**四条不可违反**：
1. 用 `GetLastError()` 区分「`ERROR_NO_MORE_*` = 正常结束」与「真错误」，不要用 `Ok/Err` 判断枚举是否结束。
2. **分批处理 + 每批检查取消**（`cancelled()`）——这是「永不冻结」的根：一次枚举几万条时，回调上屏、可取消，绝不一次性攒。
3. **缓冲复用**（`Vec::with_capacity` / `std::mem::replace`），避免每项分配。
4. **句柄用后即关**（`FindClose`/`RegCloseKey`/`CloseHandle`），任何返回路径都要关，最好 RAII 或在同函数内 `let _ = ...`。

---

## 3. 宽字符（WTF-16）处理

- 入参：`PCWSTR(pattern.as_ptr())` 传宽字符串指针；构建用 `w!` 宏或 `encode_utf16().collect::<Vec<u16>>()`。
- 出参：宽字符缓冲 → 用 `String::from_utf16_lossy(&buf[..len])`（或 `wide_to_string`），**不要** `from_utf8` 直接转。
- 文件名可能含非法 UTF-16 序列（非 BMP / 孤立代理项），用 `lossy` 防 panic。

---

## 4. 参考样本清单（rustyfiles，MIT，可对照读）

| 我们的关注点 | rustyfiles 文件 | 说明 |
|---|---|---|
| 文件枚举循环 | `crates/rf-win/src/listing.rs` | `FindFirstFileExW`+`FindNextFileW`+分批+取消+`FindClose`（本笔记 §2 片段） |
| 注册表写/句柄 | `crates/rf-shellguard/src/win/registry.rs` | `RegOpenKeyExW`+`RegCloseKey` 用后即关 |
| 缩略图/图标 | `crates/rf-win/src/thumbs.rs`、`thumb_disk.rs` | 缩略图异步生成（IO 不阻塞 UI 的又一印证） |
| 上下文菜单 | `crates/rf-app/src/ctx_menu.rs` | 完整 Shell 上下文菜单（`IContextMenu` 用法） |

> 引用许可：MIT，作者 gelenmedya。对照学习用，不复制进我们仓库。

---

## 5. 关联约定

- AGENTS.md **§2.5 Windows FFI 边界**（长度语义先查 MSDN + 枚举必须配默认跑真机冒烟测试）——本笔记是它的展开。
- 真机冒烟测试：`computer_use_os.rs` 的 `software_find_reads_display_name`（默认跑）与 `software_find_live_coreldraw`（`#[ignore]`）。
- 异步 IO / 文件工具架构约定：AGENTS.md **§2.6**（见下）。

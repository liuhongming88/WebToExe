// Windows 端 Web 桌面应用启动器（H5 降级流水线用）。
//
// 编译时把 index.html 以 RCDATA 资源（名称 APP_HTML）嵌进 exe；
// 运行时释放到 exe 同目录，再用 Edge 的「应用窗口」打开（无地址栏，像个独立桌面程序）。
// 机器上没有 Edge 时交给系统默认浏览器。整个程序只依赖 shell32，不需要 WebView2 SDK。
//
// 启动屏：assets/splash.png 存在时以 RCDATA（名称 APP_SPLASH）一并内嵌，
// 启动器先居中显示启动屏约 1.2 秒（GDI+ 渲染 PNG），再拉起浏览器，
// 避免双击后到页面出现前的空白等待。未配置启动屏时静默跳过。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <objbase.h>    // IStream（CreateStreamOnHGlobal）
#include <propidl.h>    // PROPID（gdiplus 头依赖）
#include <gdiplus.h>
#include <cstdio>
#include <cstring>      // memcmp / strlen
#include <cwchar>       // wcscmp（资源降级路径用）
#include <string>
#include <cstdlib>      // strtol

// 资源内嵌兜底：windres 不可用时构建会生成 app_embed.h 并传 -DWTE_EMBED_PAYLOAD，
// 此时页面/元数据以 C++ 数组编进只读数据段，完全不需要 PE 资源节。
// 注意宏不能叫 WTE_EMBED_HTML —— 那会与头文件里的数组同名，预处理后变成 `1[]`。
#ifdef WTE_EMBED_PAYLOAD
#include "app_embed.h"
#endif

// 资源读取统一入口：先找 PE 资源节（正常构建），再退到内嵌数组（windres 降级构建）。
static bool get_payload(const wchar_t* name, const void** out, DWORD* size) {
    HRSRC res = FindResourceW(NULL, name, RT_RCDATA);
    if (res) {
        DWORD n = SizeofResource(NULL, res);
        const void* d = LockResource(LoadResource(NULL, res));
        if (d && n > 0) {
            *out = d;
            *size = n;
            return true;
        }
    }
#ifdef WTE_EMBED_PAYLOAD
    if (wcscmp(name, L"APP_HTML") == 0) {
        *out = WTE_EMBED_HTML;
        *size = WTE_EMBED_HTML_LEN;
        return true;
    }
#ifdef WTE_HAS_EMBED_META
    if (wcscmp(name, L"APP_META") == 0) {
        *out = WTE_EMBED_META;
        *size = WTE_EMBED_META_LEN;
        return true;
    }
#endif
#endif
    return false;
}

// 把内嵌页面写到 exe 同目录，成功返回 true
static bool release_html(const wchar_t* path) {
    const void* data = NULL;
    DWORD size = 0;
    if (!get_payload(L"APP_HTML", &data, &size)) return false;
    if (!data || size == 0) return false;
    FILE* f = _wfopen(path, L"wb");
    if (!f) return false;
    fwrite(data, 1, size, f);
    fclose(f);
    return true;
}

// 释放本地化的 CDN 资源：assets.txt 每行「资源名|文件名」，写到 exe 同目录 assets/
// 这样 index.html 里的 ./assets/xxx.js 才能在内嵌 exe 运行时找到实体文件。
static void release_assets(const std::wstring& dir) {
    HRSRC man = FindResourceW(NULL, L"APP_ASSETS", RT_RCDATA);
    if (!man) return;
    DWORD size = SizeofResource(NULL, man);
    const char* data = (const char*)LockResource(LoadResource(NULL, man));
    if (!data || size == 0) return;
    std::wstring assets_dir = dir + L"\\assets";
    CreateDirectoryW(assets_dir.c_str(), NULL);
    std::string text(data, size);
    size_t pos = 0;
    while (pos < text.size()) {
        size_t nl = text.find('\n', pos);
        std::string line = text.substr(pos, nl == std::string::npos ? std::string::npos : nl - pos);
        pos = (nl == std::string::npos) ? text.size() : nl + 1;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        size_t bar = line.find('|');
        if (bar == std::string::npos) continue;
        std::string res_name = line.substr(0, bar);
        std::string file_name = line.substr(bar + 1);
        if (res_name.empty() || file_name.empty()) continue;
        std::wstring wres(res_name.begin(), res_name.end());
        HRSRC res = FindResourceW(NULL, wres.c_str(), RT_RCDATA);
        if (!res) continue;
        DWORD n = SizeofResource(NULL, res);
        const void* blob = LockResource(LoadResource(NULL, res));
        if (!blob || n == 0) continue;
        std::wstring out = assets_dir + L"\\" + std::wstring(file_name.begin(), file_name.end());
        FILE* f = _wfopen(out.c_str(), L"wb");
        if (!f) continue;
        fwrite(blob, 1, n, f);
        fclose(f);
    }
}

// 当前 exe 所在目录
static std::wstring exe_dir() {
    wchar_t buf[MAX_PATH * 2];
    DWORD n = GetModuleFileNameW(NULL, buf, MAX_PATH * 2);
    std::wstring s(buf, n);
    size_t i = s.find_last_of(L"\\/");
    return (i == std::wstring::npos) ? std::wstring(L".") : s.substr(0, i);
}

// ---------- meta.json 轻量解析（仅需 window 段几个字段，不引入完整 JSON 库） ----------
// 搜索整段 JSON 里 "key": value 模式，value 可以是整数、true/false、或字符串（返回截断前）。
// 因为我们的 schema 里不会有重名 width/height/maximized 字段，直接全局搜索即可。

static bool find_json_int(const char* json, size_t json_len, const char* key, int* out) {
    size_t key_len = strlen(key);
    for (size_t i = 0; i + key_len + 4 < json_len; i++) {
        // 匹配 "key" 序列
        if (json[i] == '"' && memcmp(json + i + 1, key, key_len) == 0 && json[i + key_len + 1] == '"') {
            size_t p = i + key_len + 2;
            // 跳过空格
            while (p < json_len && (json[p] == ' ' || json[p] == '\t' || json[p] == '\r' || json[p] == '\n')) p++;
            if (p >= json_len || json[p] != ':') continue;
            p++; // 跳过 ':'
            while (p < json_len && (json[p] == ' ' || json[p] == '\t')) p++;
            if (p >= json_len) continue;
            // value 以数字开头 → 解析整数
            if (json[p] == '-' || (json[p] >= '0' && json[p] <= '9')) {
                char* end = NULL;
                long v = strtol(json + p, &end, 10);
                if (end != json + p) { *out = (int)v; return true; }
            }
        }
    }
    return false;
}

static bool find_json_bool(const char* json, size_t json_len, const char* key, bool* out) {
    size_t key_len = strlen(key);
    for (size_t i = 0; i + key_len + 4 < json_len; i++) {
        if (json[i] == '"' && memcmp(json + i + 1, key, key_len) == 0 && json[i + key_len + 1] == '"') {
            size_t p = i + key_len + 2;
            while (p < json_len && (json[p] == ' ' || json[p] == '\t' || json[p] == '\r' || json[p] == '\n')) p++;
            if (p >= json_len || json[p] != ':') continue;
            p++;
            while (p < json_len && (json[p] == ' ' || json[p] == '\t')) p++;
            if (p + 4 <= json_len && memcmp(json + p, "true", 4) == 0) { *out = true; return true; }
            if (p + 5 <= json_len && memcmp(json + p, "false", 5) == 0) { *out = false; return true; }
        }
    }
    return false;
}

// 从 APP_META 资源里提取 window 段；资源不存在或字段缺失时保持默认值不变。
static void extract_window_from_meta(int* win_w, int* win_h, bool* maximized) {
    const void* data = NULL;
    DWORD size = 0;
    // 旧产物没有 meta 资源 → 用默认值；内嵌降级构建同样走这里
    if (!get_payload(L"APP_META", &data, &size)) return;
    if (!data || size == 0) return;
    const char* json = (const char*)data;
    size_t n = (size_t)size;
    // 只有当 "window" 键存在时才尝试提取内部字段（防止意外匹配到非 window 段里的同名字段）
    bool has_window_section = false;
    for (size_t i = 0; i + 9 < n; i++) {
        if (json[i] == '"' && memcmp(json + i + 1, "window", 6) == 0 && json[i + 7] == '"') {
            has_window_section = true; break;
        }
    }
    if (!has_window_section) return;
    int w = *win_w, h = *win_h;
    bool max = *maximized;
    if (find_json_int(json, n, "width", &w)) *win_w = w;
    if (find_json_int(json, n, "height", &h)) *win_h = h;
    if (find_json_bool(json, n, "maximized", &max)) *maximized = max;
    // 安全钳位：窗口尺寸不能离谱
    if (*win_w < 400) *win_w = 400;
    if (*win_h < 300) *win_h = 300;
    if (*win_w > 8192) *win_w = 8192;
    if (*win_h > 8192) *win_h = 8192;
}

// 本地路径 → 合法的 file:// URL（UTF-8 后 percent-encode 非保留字符）。
// Chromium 的 --app= 参数走 GURL 解析，未编码的中文会让 URL 判为非法，
// 表现为只打开一个空白新标签页。
static std::wstring to_file_url(const std::wstring& path) {
    int need = WideCharToMultiByte(CP_UTF8, 0, path.c_str(), (int)path.size(), NULL, 0, NULL, NULL);
    std::string utf8(need > 0 ? (size_t)need : 0, '\0');
    if (need > 0) {
        WideCharToMultiByte(CP_UTF8, 0, path.c_str(), (int)path.size(), &utf8[0], need, NULL, NULL);
    }
    static const wchar_t* HEX = L"0123456789ABCDEF";
    std::wstring url = L"file:///";
    for (char c : utf8) {
        unsigned char ch = (unsigned char)c;
        if (ch == '\\') {
            url.push_back(L'/');
            continue;
        }
        const bool keep = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                          (ch >= '0' && ch <= '9') || ch == '/' || ch == ':' || ch == '.' ||
                          ch == '-' || ch == '_' || ch == '~';
        if (keep) {
            url.push_back((wchar_t)ch);
        } else {
            url.push_back(L'%');
            url.push_back(HEX[ch >> 4]);
            url.push_back(HEX[ch & 0x0F]);
        }
    }
    return url;
}

// ---------- 启动屏：GDI+ 渲染内嵌 PNG，居中窗口显示约 1.2 秒 ----------
static Gdiplus::Bitmap* g_splash_bmp = nullptr;

static void paint_splash(HWND hwnd) {
    PAINTSTRUCT ps;
    HDC dc = BeginPaint(hwnd, &ps);
    RECT rc;
    GetClientRect(hwnd, &rc);
    int cw = rc.right - rc.left;
    int ch = rc.bottom - rc.top;
    if (g_splash_bmp && g_splash_bmp->GetLastStatus() == Gdiplus::Ok) {
        int iw = (int)g_splash_bmp->GetWidth();
        int ih = (int)g_splash_bmp->GetHeight();
        // 保持宽高比缩放到窗口内居中，不拉伸
        double scale = (double)std::min(cw, ch) / (double)std::max(iw, ih);
        int w = (int)(iw * scale), h = (int)(ih * scale);
        if (w < 1) w = 1;
        if (h < 1) h = 1;
        Gdiplus::Graphics g(dc);
        g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
        g.DrawImage(g_splash_bmp, (cw - w) / 2, (ch - h) / 2, w, h);
    }
    EndPaint(hwnd, &ps);
}

static LRESULT CALLBACK splash_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_PAINT:
            paint_splash(hwnd);
            return 0;
        case WM_ERASEBKGND:
            return 1; // 不擦背景，避免闪烁
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

// 显示启动屏。返回后调用方继续拉起浏览器。无资源则立即返回。
static void show_splash(ULONG_PTR gdiplus_token, int duration_ms) {
    HRSRC res = FindResourceW(NULL, L"APP_SPLASH", RT_RCDATA);
    if (!res) return;
    DWORD size = SizeofResource(NULL, res);
    const void* data = LockResource(LoadResource(NULL, res));
    if (!data || size == 0) return;

    // 资源内存 → IStream（GDI+ 从内存解码 PNG）
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, size);
    if (!mem) return;
    void* dst = GlobalLock(mem);
    if (dst) {
        memcpy(dst, data, size);
        GlobalUnlock(mem);
        IStream* stream = nullptr;
        if (SUCCEEDED(CreateStreamOnHGlobal(mem, TRUE, &stream)) && stream) {
            Gdiplus::Bitmap* bmp = new Gdiplus::Bitmap(stream);
            stream->Release();
            if (bmp->GetLastStatus() == Gdiplus::Ok) {
                g_splash_bmp = bmp;
            } else {
                delete bmp;
            }
        }
    }
    if (!g_splash_bmp) {
        GlobalFree(mem);
        return;
    }

    int iw = (int)g_splash_bmp->GetWidth();
    int ih = (int)g_splash_bmp->GetHeight();
    int win_w = iw + 40;  // 留边距
    int win_h = ih + 40;
    int sw = GetSystemMetrics(SM_CXSCREEN);
    int sh = GetSystemMetrics(SM_CYSCREEN);
    int x = (sw - win_w) / 2;
    int y = (sh - win_h) / 2;

    WNDCLASSW wc = {};
    wc.lpfnWndProc = splash_proc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.lpszClassName = L"WebToExeLhmSplash";
    wc.hCursor = LoadCursorW(NULL, IDC_WAIT);
    RegisterClassW(&wc);
    HWND hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        L"WebToExeLhmSplash", L"", WS_POPUP,
        x, y, win_w, win_h, NULL, NULL, wc.hInstance, NULL);
    if (hwnd) {
        ShowWindow(hwnd, SW_SHOWNORMAL);
        UpdateWindow(hwnd);
        MSG msg;
        DWORD t0 = GetTickCount();
        while (GetTickCount() - t0 < (DWORD)duration_ms) {
            if (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            } else {
                Sleep(16);
            }
        }
        DestroyWindow(hwnd);
    }
    delete g_splash_bmp;
    g_splash_bmp = nullptr;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int) {
    // 启动 GDI+（仅当存在启动屏资源时才初始化，最小化开销）
    ULONG_PTR gdiplus_token = 0;
    bool gdiplus_on = false;
    {
        HRSRC res = FindResourceW(NULL, L"APP_SPLASH", RT_RCDATA);
        if (res) {
            Gdiplus::GdiplusStartupInput in;
            if (Gdiplus::GdiplusStartup(&gdiplus_token, &in, NULL) == Gdiplus::Ok) {
                gdiplus_on = true;
            }
        }
    }

    std::wstring dir = exe_dir();
    std::wstring page = dir + L"\\index.html";
    if (!release_html(page.c_str())) {
        MessageBoxW(NULL, L"页面资源释放失败，请重新生成程序。", L"WebToExeLhm", MB_ICONERROR | MB_OK);
        if (gdiplus_on) Gdiplus::GdiplusShutdown(gdiplus_token);
        return 1;
    }
    // 同步释放本地化的 CDN 资源（./assets/xxx.js / xxx.css）
    release_assets(dir);

    // 启动屏：显示约 1.2 秒，让双击后到页面出现之间不空白
    if (gdiplus_on) {
        show_splash(gdiplus_token, 1200);
    }

    // file:///C:/... 形式，且必须 percent-encode：
    // Chromium 对 --app 的地址做严格 GURL 校验，路径里的中文（项目名几乎都带中文）
    // 会让整条 URL 判为非法 → 浏览器只弹一个空白「新建标签页」，看起来就是「运行是空的」。
    std::wstring url = to_file_url(page);

    // 优先用 Chromium 内核浏览器的「应用窗口」打开（无地址栏，像独立桌面程序）。
    // 强制开启 DevTools（F12 被 --app 模式屏蔽时也能直接看 Console）；
    // 设置环境变量 WTE_NO_DEVTOOLS=1 可关闭，用于正式发布。
    bool with_devtools = true;
    {
        wchar_t flag[8] = {0};
        DWORD n = GetEnvironmentVariableW(L"WTE_NO_DEVTOOLS", flag, 8);
        if (n == 1 && flag[0] == L'1') with_devtools = false;
    }

    // 窗口尺寸：先取 meta.json 的 window 段，缺失时用硬编码默认 1120×760（向后兼容）
    int win_w = 1120, win_h = 760;
    bool maximized = false;
    extract_window_from_meta(&win_w, &win_h, &maximized);

    // 动态构建 args：--window-size=W,H + 可选 --start-maximized
    std::wstring args = L"--app=\"" + url + L"\"";
    wchar_t size_buf[48];
    swprintf_s(size_buf, L" --window-size=%d,%d", win_w, win_h);
    args += size_buf;
    if (maximized) args += L" --start-maximized";
    if (with_devtools) args += L" --auto-open-devtools-for-tabs";

    // 候选浏览器按「注册名 → 各渠道安装路径（系统级 + 用户级）→ 默认浏览器」三级兜底。
    // 注意：不能只写 msedge.exe / chrome.exe 加 4 条固定路径 —— 只装了 Edge Beta/Dev 的机器
    // 会全部落空，表现为双击 exe 后什么都没发生（页面空白/无窗口），必须覆盖渠道版本。
    std::wstring local_appdata;
    {
        wchar_t buf[MAX_PATH] = {0};
        if (GetEnvironmentVariableW(L"LOCALAPPDATA", buf, MAX_PATH) > 0) local_appdata = buf;
    }
    std::wstring candidates[16];
    int cand_n = 0;
    auto add_candidate = [&](const std::wstring& p) {
        if (!p.empty() && cand_n < 16) candidates[cand_n++] = p;
    };
    add_candidate(L"msedge.exe");
    add_candidate(L"chrome.exe");
    for (const wchar_t* base : {L"C:\\Program Files (x86)", L"C:\\Program Files"}) {
        add_candidate(std::wstring(base) + L"\\Microsoft\\Edge\\Application\\msedge.exe");
        add_candidate(std::wstring(base) + L"\\Microsoft\\Edge Beta\\Application\\msedge.exe");
        add_candidate(std::wstring(base) + L"\\Microsoft\\Edge Dev\\Application\\msedge.exe");
        add_candidate(std::wstring(base) + L"\\Google\\Chrome\\Application\\chrome.exe");
    }
    if (!local_appdata.empty()) {
        add_candidate(local_appdata + L"\\Microsoft\\Edge\\Application\\msedge.exe");
        add_candidate(local_appdata + L"\\Microsoft\\Edge Beta\\Application\\msedge.exe");
        add_candidate(local_appdata + L"\\Google\\Chrome\\Application\\chrome.exe");
    }

    bool opened = false;
    for (int i = 0; i < cand_n && !opened; ++i) {
        const std::wstring& browser = candidates[i];
        // 带路径的候选先确认存在，少一次无效 ShellExecute；裸名交给系统自己找
        if (browser.find(L'\\') != std::wstring::npos &&
            GetFileAttributesW(browser.c_str()) == INVALID_FILE_ATTRIBUTES) {
            continue;
        }
        INT_PTR r = (INT_PTR)ShellExecuteW(NULL, L"open", browser.c_str(), args.c_str(), dir.c_str(), SW_SHOWNORMAL);
        if (r > 32) opened = true;
    }
    // 最后兜底：交给系统默认浏览器直接打开 index.html（非 Chromium 浏览器也能正常显示）
    if (!opened) {
        INT_PTR r = (INT_PTR)ShellExecuteW(NULL, L"open", page.c_str(), NULL, dir.c_str(), SW_SHOWNORMAL);
        if (r > 32) opened = true;
    }
    if (!opened) {
        MessageBoxW(NULL,
                    L"没有找到可用浏览器（Edge / Chrome / 系统默认浏览器）。\n"
                    L"请安装 Microsoft Edge 或 Google Chrome 后重新运行。",
                    L"WebToExeLhm", MB_ICONERROR | MB_OK);
        if (gdiplus_on) Gdiplus::GdiplusShutdown(gdiplus_token);
        return 2;
    }

    if (gdiplus_on) Gdiplus::GdiplusShutdown(gdiplus_token);
    return 0;
}

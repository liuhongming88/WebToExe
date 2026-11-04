// Windows 端 Web 桌面应用启动器（H5 降级流水线用）。
//
// 编译时把 index.html 以 RCDATA 资源（名称 APP_HTML）嵌进 exe；
// 运行时释放到 exe 同目录，再用 Edge 的「应用窗口」打开（无地址栏，像个独立桌面程序）。
// 机器上没有 Edge 时交给系统默认浏览器。整个程序只依赖 shell32，不需要 WebView2 SDK。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <cstdio>
#include <string>

// 把内嵌页面写到 exe 同目录，成功返回 true
static bool release_html(const wchar_t* path) {
    HRSRC res = FindResourceW(NULL, L"APP_HTML", RT_RCDATA);
    if (!res) return false;
    DWORD size = SizeofResource(NULL, res);
    const void* data = LockResource(LoadResource(NULL, res));
    if (!data || size == 0) return false;
    FILE* f = _wfopen(path, L"wb");
    if (!f) return false;
    fwrite(data, 1, size, f);
    fclose(f);
    return true;
}

// 当前 exe 所在目录
static std::wstring exe_dir() {
    wchar_t buf[MAX_PATH * 2];
    DWORD n = GetModuleFileNameW(NULL, buf, MAX_PATH * 2);
    std::wstring s(buf, n);
    size_t i = s.find_last_of(L"\\/");
    return (i == std::wstring::npos) ? std::wstring(L".") : s.substr(0, i);
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int) {
    std::wstring dir = exe_dir();
    std::wstring page = dir + L"\\index.html";
    if (!release_html(page.c_str())) {
        MessageBoxW(NULL, L"页面资源释放失败，请重新生成程序。", L"WebToExe", MB_ICONERROR | MB_OK);
        return 1;
    }

    // file:///C:/... 形式（Edge 对反斜杠不友好）
    std::wstring url = page;
    for (size_t i = 0; i < url.size(); ++i) {
        if (url[i] == L'\\') url[i] = L'/';
    }
    url = L"file:///" + url;

    // 优先用 Chromium 内核浏览器的「应用窗口」打开（无地址栏，像独立桌面程序）。
    // 先用 App Paths 里注册的名字（Edge / Edge Beta / Chrome 都注册过，覆盖非标准安装位置），
    // 再用常见安装路径兜底。
    std::wstring args = L"--app=\"" + url + L"\" --window-size=1120,760";
    const wchar_t* by_name[] = {L"msedge.exe", L"chrome.exe"};
    for (const wchar_t* name : by_name) {
        INT_PTR r = (INT_PTR)ShellExecuteW(NULL, L"open", name, args.c_str(), dir.c_str(), SW_SHOWNORMAL);
        if (r > 32) return 0;
    }
    const wchar_t* by_path[] = {
        L"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        L"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        L"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        L"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    };
    for (const wchar_t* exe : by_path) {
        if (GetFileAttributesW(exe) == INVALID_FILE_ATTRIBUTES) continue;
        INT_PTR r = (INT_PTR)ShellExecuteW(NULL, L"open", exe, args.c_str(), dir.c_str(), SW_SHOWNORMAL);
        if (r > 32) return 0;
    }

    // 都没找到：用系统默认浏览器打开页面
    ShellExecuteW(NULL, L"open", page.c_str(), NULL, dir.c_str(), SW_SHOWNORMAL);
    return 0;
}

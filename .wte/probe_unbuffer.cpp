// 平台注入（每个控制台工程都会编译进来，不依赖 AI 是否写对）：
// ① 输出被重定向时让 stdout/stderr 变成无缓冲，运行探针才能看到首帧；
// ② 进程一启动就把控制台代码页切成 UTF-8 —— 源码/可执行字符集都是 UTF-8，
//    控制台默认却是 GBK(936)，不切就会满屏「鎺у埗鍙?」乱码。
//    这里直接用 Win32 API，不走 system("chcp")：PATH/PATHEXT 被裁剪时
//    外部命令会报「'chcp' 不是内部或外部命令」，代码页也就没切成。
#include <cstdio>
#include <io.h>
#ifdef _WIN32
#include <windows.h>
#endif

__attribute__((constructor(101))) void wte_prepare_stdio() {
#ifdef _WIN32
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);
#endif
    int fd = _fileno(stdout);
    if (fd >= 0 && _isatty(fd) == 0) {
        setvbuf(stdout, nullptr, _IONBF, 0);
    }
    int fde = _fileno(stderr);
    if (fde >= 0 && _isatty(fde) == 0) {
        setvbuf(stderr, nullptr, _IONBF, 0);
    }
}

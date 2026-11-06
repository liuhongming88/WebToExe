# 技能：Win32 打地鼠小游戏（gitee_test_hitmouse）

你正在编写一个 Windows 桌面小游戏，使用 MinGW-w64 (g++ 13.2.0) 编译，
链接时平台会自动追加 -mwindows（隐藏控制台黑框）。

## 硬性约束
1. 只允许使用纯 Win32 API（#include <windows.h>），禁止 Qt/MFC/wxWidgets 等第三方框架。
2. 入口函数必须是：
   int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR lpCmdLine, int nCmdShow)
3. 在 #include <windows.h> 之前加 #define WIN32_LEAN_AND_MEAN，避免宏冲突。
4. 使用 CreateWindowEx 创建窗口、标准消息循环（GetMessage/TranslateMessage/DispatchMessage），
   窗口过程用 LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM)。
5. 窗口必须能正常关闭：处理 WM_DESTROY 并调用 PostQuitMessage(0)，严禁关不掉的窗口。
6. 代码必须完整放在 ```cpp 代码块中，严禁截断；单文件即可，不要拆多文件。

## 游戏需求
1. 3×3 共 9 个洞，地鼠随机从洞里冒出来，每次冒头持续约 1 秒；
2. 用 SetTimer 驱动刷新（建议 800~1200ms 一个周期），用 InvalidateRect 触发重绘；
3. 鼠标左键点击（WM_LBUTTONDOWN）命中地鼠：加 1 分，并立刻换下一个洞；
4. 30 秒倒计时（用 GetTickCount 计时），结束后停止出鼠，
   在窗口中央显示总分和「再玩一次」按钮（WM_LBUTTONDOWN 判断按钮矩形区域后重置状态）；
5. 全程用纯色圆角矩形绘制（Ellipse / RoundRect），不需要任何图片素材；
6. 界面用大字体（CreateFont 或 DrawTextA 配 28~40 号字）、鲜明配色，可爱风格；
7. 中文文案用 UTF-8 字符串字面量（u8"打地鼠"），禁止输出乱码。

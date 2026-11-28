@echo off
echo ran %date% %time% > C:\Users\Administrator\wte-task-ran.txt
cd /d "E:\WebToExe 工业级多智能体工作台\app"
"E:\WebToExe 工业级多智能体工作台\app\src-tauri\target\debug\web-to-exe.exe"
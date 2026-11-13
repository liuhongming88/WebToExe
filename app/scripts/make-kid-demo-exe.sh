#!/usr/bin/env bash
# 宣传素材：用与产品完全一致的流水线参数真实编译儿童模式「猜数字大挑战」exe。
# 与 tests/web_exe_kid_compile.rs 同源：web_exe_loader.cpp + kid.ico + g++ 静态链接 -mwindows。
# 用法: ./app/scripts/make-kid-demo-exe.sh [输出目录]   （默认 D:\wte-kid\out）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T="$ROOT/app/src-tauri"
OUT="${1:-/d/wte-kid/out}"
WORK="$(mktemp -d /tmp/wte-kid-demo-XXXX)"

GXX="$(command -v g++ || true)"
if [ -z "$GXX" ]; then GXX="/c/Qt/Tools/mingw1120_64/bin/g++.exe"; fi
WINDRES="${GXX%g++*}windres.exe"
[ -f "$WINDRES" ] || WINDRES="$(command -v windres)"

mkdir -p "$OUT"

# 1) 儿童页面 + Base64 favicon + 🎮 标题（与 web_exe.rs 加工逻辑一致）
B64="$(base64 -w0 "$T/icons/kid-32.png")"
cat > "$WORK/index.html" <<EOF
<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<link rel="icon" type="image/png" href="data:image/png;base64,$B64">
<title>🎮 猜数字大挑战</title>
<style>
body{font-family:"Microsoft YaHei",Arial;text-align:center;margin-top:60px;background:#f2f7ff}
h1{color:#ff5f7e}.box{display:inline-block;background:#fff;border-radius:16px;padding:24px 32px;box-shadow:0 6px 24px rgba(80,120,255,.15)}
input{padding:10px;font-size:18px;border:2px solid #ffd166;border-radius:10px;width:120px;text-align:center}
button{padding:10px 22px;font-size:18px;border:0;border-radius:10px;background:#ffd166;color:#5b3a00;cursor:pointer;margin-left:10px}
#msg{margin-top:18px;font-size:20px;font-weight:700;color:#118ab2}
</style>
</head>
<body>
<div class="box">
<h1>🎮 猜数字大挑战</h1>
<p>我想了一个 1~100 的数字，来猜猜看！</p>
<input id="in" placeholder="1-100">
<button onclick="guess()">猜</button>
<div id="msg"></div>
</div>
<script>
let n=Math.floor(Math.random()*100)+1, tried=0;
function guess(){
  let v=+document.getElementById('in').value, m=document.getElementById('msg');
  if(!v){m.innerText='先输入一个数字呀～';return}
  tried++;
  if(v===n){m.innerText='🎉 猜对了！用了 '+tried+' 次'}
  else{m.innerText=v>n?'太大了！':'太小了！'}
}
</script>
</body>
</html>
EOF

# 2) 资源：儿童模式图标 + 内嵌 HTML
cp "$T/icons/kid.ico" "$WORK/app.ico"
printf 'APP_HTML RCDATA "index.html"\n1 ICON "app.ico"\n' > "$WORK/app.rc"

# 3) 启动器源码（与产品同一份）
cp "$T/src/builder/web_exe_loader.cpp" "$WORK/loader.cpp"

# 4) 编译（参数与 web_exe.rs 一致）
cd "$WORK"
"$WINDRES" app.rc -o app_res.o
"$GXX" -std=c++17 -O2 -static -static-libgcc -static-libstdc++ -municode -mwindows \
  loader.cpp app_res.o -lshell32 -lgdiplus -lgdi32 -lole32 \
  -o "$OUT/猜数字大挑战.exe"

echo "✅ 已编译: $OUT/猜数字大挑战.exe ($(stat -c%s "$OUT/猜数字大挑战.exe") B)"
rm -rf "$WORK"

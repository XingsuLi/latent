#!/bin/bash
# 构建 Latent.app：编译 Swift、编译 Core Image Metal 着色器、组装应用包。
set -euo pipefail
cd "$(dirname "$0")"
APP="build/Latent.app"
swift build -c release 2>&1 | grep -E "error|warning: unre|Compiling|Build complete|Linking" | grep -v "^\[" | tail -40 || true
BIN="$(swift build -c release --show-bin-path)/Latent"
[ -x "$BIN" ] || { echo "BUILD FAILED"; exit 1; }
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
xcrun metal -c -fcikernel Kernels/Kernels.metal -o build/Kernels.air
xcrun metallib -cikernel build/Kernels.air -o "$APP/Contents/Resources/Kernels.ci.metallib"
cp "$BIN" "$APP/Contents/MacOS/Latent"
cp Support/Info.plist "$APP/Contents/Info.plist"
[ -f Support/AppIcon.icns ] && cp Support/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "OK -> $APP"

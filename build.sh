#!/bin/bash
# 构建 Latent.app：编译 Swift（ARM 与 Intel 通用）、编译 Core Image Metal 着色器、组装应用包。
set -euo pipefail
cd "$(dirname "$0")"
APP="build/Latent.app"
MIN="$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' Support/Info.plist)"    # 最低系统版本只在 Info.plist 和 Package.swift 里写
ARCHS=(--arch arm64 --arch x86_64)
swift build -c release "${ARCHS[@]}"
BIN="$(swift build -c release "${ARCHS[@]}" --show-bin-path)/Latent"
[ -x "$BIN" ] || { echo "BUILD FAILED"; exit 1; }
# 先编译着色器，成功了再动旧的应用包。不指定最低版本的话，编出来的着色器只能在当前这版系统上加载
mkdir -p build
xcrun metal -c -fcikernel -mmacosx-version-min="$MIN" Kernels/Kernels.metal -o build/Kernels.air
xcrun metallib -cikernel build/Kernels.air -o build/Kernels.ci.metallib
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
# 系统按二进制里的 SDK 版本决定沿用哪一代的界面行为，固定为 14.0，免得随最低版本一起变
vtool -set-build-version macos "$MIN" 14.0 -replace -output "$APP/Contents/MacOS/Latent" "$BIN" 2>/dev/null
cp build/Kernels.ci.metallib "$APP/Contents/Resources/"
cp Support/Info.plist "$APP/Contents/Info.plist"
[ -f Support/AppIcon.icns ] && cp Support/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "OK -> $APP"

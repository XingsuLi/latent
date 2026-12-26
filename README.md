# Latent

照片编辑器，有 macOS 和 Windows 两个版本：非破坏性编辑，GPU 实时渲染，直接浏览磁盘上的文件夹。支持 JPEG、PNG、TIFF、HEIC 和相机 RAW。

*A photo editor for macOS and Windows — non-destructive, GPU-rendered (Core Image + Metal / WebGL2), built around plain folders on disk.*

> **Latent（潜影）**：胶片曝光之后、显影之前那张看不见的影像。

![图库](docs/library.jpg)
![编辑](docs/editor.jpg)

## 功能

- **调色**：曝光、对比度、高光、阴影、色温、饱和度、曲线、HSL、三路色轮、黑白混合、`.cube` LUT
- **细节与效果**：锐化、降噪、纹理、清晰度、去雾、暗角、颗粒
- **镜头与几何**：畸变、色差校正；裁剪、拉直、旋转、透视
- **局部调整**：线性、径向、画笔、亮度范围、颜色范围、主体识别六种蒙版
- **修复**：污点仿制与修复
- **预览**：按住照片看原图、溢出警告、伪色、峰值对焦、直方图、波形图
- **图库**：添加文件夹即可浏览，不导入、不复制；原图永远不动，调整单独存放
- **导出**：JPEG / PNG / TIFF / HEIC（Windows 版为 AVIF），支持批量

## 系统要求

**Windows**：Windows 10 或 11（64 位）。到 [Releases](https://github.com/XingsuLi/latent/releases) 下载安装包，说明见 [windows/README.md](windows/README.md)。

**macOS**：macOS 12 或更新版本，Apple 芯片和 Intel 都可以。macOS 12 和 13 没有新系统的通用抠图模型，主体识别改用人像分割和显著性检测，物体边缘会粗一些，也更容易提示“没有识别到”。

## 构建 macOS 版

需要 Xcode 15 或更新版本。构建出的应用同时包含 ARM 和 Intel 两种版本，可以直接拷到别的 Mac 上用。

```bash
./build.sh
```

如果提示缺少 Metal Toolchain（Xcode 26 起需要单独安装），先运行：

```bash
xcodebuild -downloadComponent MetalToolchain
```

```bash
open build/Latent.app
```

## 快捷键

| 按键 | 作用 |
|---|---|
| `A` `C` `M` `H` | 调整 / 裁剪 / 蒙版 / 修复 |
| `G` 或 `Esc` | 图库与编辑之间切换 |
| `←` `→` | 上一张 / 下一张 |
| 按住照片 | 查看原图 |
| `⌘E` | 导出 |
| `⇧⌘C` / `⇧⌘V` | 复制 / 粘贴调整 |

Windows 上把 `⌘` 换成 `Ctrl`。

## 许可

[MIT](LICENSE)

# Latent

原生 macOS 照片编辑器：非破坏性编辑，GPU 实时渲染，直接浏览磁盘上的文件夹。支持 JPEG、PNG、TIFF、HEIC 和相机 RAW。

*A native macOS photo editor — non-destructive, GPU-rendered with Core Image + Metal, built around plain folders on disk.*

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
- **导出**：JPEG / PNG / TIFF / HEIC，支持批量

## 构建

需要 macOS 14+ 和 Xcode。

```bash
./build.sh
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

## 许可

[MIT](LICENSE)

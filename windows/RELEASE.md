Latent 的 Windows 版：非破坏性照片编辑器，功能和界面与 macOS 版一致。需要 Windows 10 或 11（64 位）。

**下载哪个**
- `Latent-Setup-*.exe`：安装版，会创建快捷方式，并出现在图片的“打开方式”里。
- `Latent-*-win-x64.zip`：免安装，解压后运行 `Latent.exe`。

**第一次运行时**，Windows 可能提示“已保护你的电脑”，因为安装包没有购买代码签名证书。点“更多信息”→“仍要运行”即可。安装包由本仓库的 GitHub Actions 从源码构建。

**和 macOS 版的区别**
- 导出格式里用 AVIF 代替 HEIC。
- RAW 由 LibRaw 解码，默认的颜色和影调与 macOS 版会略有不同。
- 两个版本的编辑记录各存各的，不互通。

原图永远不会被修改。编辑记录保存在 `%APPDATA%\Latent`，卸载时不会删除。

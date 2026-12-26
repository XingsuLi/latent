# Latent for Windows

macOS 版 Latent 的 Windows 移植：同样的功能、界面和画面效果。Electron + TypeScript + WebGL2。

## 安装

到 [Releases](https://github.com/XingsuLi/latent/releases) 下载：

- `Latent-Setup-*.exe`：安装版
- `Latent-*-win-x64.zip`：免安装，解压后运行 `Latent.exe`

需要 Windows 10 或 11（64 位）。安装包没有代码签名，第一次运行时 Windows 可能提示“已保护你的电脑”，点“更多信息”→“仍要运行”。

## 和 macOS 版的区别

| | macOS | Windows |
|---|---|---|
| 渲染 | Core Image + Metal | WebGL2（着色器逐个移植） |
| RAW 解码 | 系统自带 | LibRaw。默认颜色和影调略有不同，“RAW 解码”面板里的选项少一些 |
| 主体识别 | 系统的视觉模型 | U²-Net，在本机运行 |
| 导出 | JPEG / PNG / TIFF / HEIC | JPEG / PNG / TIFF / AVIF |

除 RAW 的默认影调和主体识别外，两个版本的画面应当看不出差别：`test/parity.mjs` 会把两边渲染的结果逐像素对比。

编辑记录在 `%APPDATA%\Latent`，缩略图缓存在 `%LOCALAPPDATA%\Latent`。原图永远不会被修改。

## 开发

需要 Node.js 24 或更新版本。在 macOS 上也能运行，方便和 macOS 版对照。

```bash
npm install
```

```bash
npm start
```

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | 类型检查 |
| `npm test` | 单元测试。几何与曲线的基准数值由 macOS 版导出 |
| `npm run dist` | 打包安装程序，输出到 `release/` |

代码分三块，之间的约定都写在 [src/shared/api.ts](src/shared/api.ts) 和 [src/renderer/engine/types.ts](src/renderer/engine/types.ts)：

- `src/main`：主进程。读写文件、解码、编码、存编辑记录。解码在独立线程里跑
- `src/renderer/engine`：WebGL2 渲染引擎。按区域渲染，导出大图时分块
- `src/renderer/model`、`src/renderer/views`：界面

`--render <输入> <输出> <测试名>` 不启动界面，直接渲染一张图；`--script "<命令>; …"` 自动操作界面。GitHub Actions 用它们测试安装好的程序，见 [test/smoke.mjs](test/smoke.mjs) 和 [test/screens.mjs](test/screens.mjs)。

发布新版本：改 `package.json` 里的版本号和 `RELEASE.md`，再推送 `windows-v<版本号>` 标签。

第三方组件的许可见 [build/THIRD-PARTY-NOTICES.txt](build/THIRD-PARTY-NOTICES.txt)。

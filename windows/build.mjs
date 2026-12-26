// 打包：主进程、预加载脚本、解码线程、界面各成一个文件，WASM、模型等资源拷到 dist/。
// 运行时只有 sharp（带原生库）留在 node_modules 里，其余依赖都打进这几个文件。
import { build, context } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
process.chdir(root)
const production = process.argv.includes('--production'), watch = process.argv.includes('--watch')
const dist = process.argv.find(a => a.startsWith('--out='))?.slice(6) ?? 'dist'
fs.rmSync(dist, { recursive: true, force: true })
fs.mkdirSync(dist, { recursive: true })

const common = { absWorkingDir: root, bundle: true, logLevel: 'warning', sourcemap: production ? false : 'linked', minify: production, legalComments: 'none' }
const node = { ...common, platform: 'node', target: 'node24', external: ['electron', 'sharp'] }
const targets = [
  { ...node, entryPoints: ['src/main/main.ts'], outfile: dist + '/main.cjs', format: 'cjs' },
  { ...node, entryPoints: ['src/preload/preload.ts'], outfile: dist + '/preload.cjs', format: 'cjs' },
  // 解码线程用到的 WASM 库靠 import.meta.url 定位自己，所以打成 ESM；sharp 和 libheif 是 CommonJS，补上它们要的 require 和 __dirname
  { ...node, entryPoints: ['src/main/worker/decoder.ts'], outfile: dist + '/decoder.mjs', format: 'esm',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url), __dirname = import.meta.dirname;" } },
  { ...common, entryPoints: ['src/renderer/main.tsx'], outfile: dist + '/renderer.js', format: 'esm', platform: 'browser', target: 'chrome140',
    jsx: 'automatic', jsxImportSource: 'preact' },
]

const copy = (from, to = path.basename(from)) => fs.copyFileSync(from, path.join(dist, to))
copy('src/renderer/index.html')
copy('src/renderer/style.css')
copy('node_modules/@colorhythm/libraw-wasm/dist/libraw.wasm')
copy('node_modules/libheif-js/libheif-wasm/libheif.wasm')
copy('node_modules/@rmbg/model-u2netp/u2netp.onnx')
copy('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')
copy('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs')
if (fs.existsSync('build/icon.png')) copy('build/icon.png')

if (watch) for (const t of targets) await (await context(t)).watch()
else await Promise.all(targets.map(build))

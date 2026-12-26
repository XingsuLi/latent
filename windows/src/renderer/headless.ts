import { defaults, type EditParameters, type Mask, type MaskKind } from '../shared/params.ts'
import { constrainCrop, flip, resolveGeometry, rotateQuarter } from '../shared/geometry.ts'
import { defaultExport, type ExportFormat, type LatentAPI, type Level } from '../shared/api.ts'
import { type Engine, type Photo, plainOptions, type RenderOptions } from './engine/types.ts'

const names = ['identity', 'tone', 'curves', 'hsl', 'bw', 'grade', 'detail', 'effects', 'optics', 'geometry', 'rotate', 'uncropped',
  'masks', 'overlay', 'subject', 'spots', 'spot_clone', 'spot_heal', 'peaking', 'false', 'clip']

/** 与 macOS 版 Main.swift 里的 testParams 逐项对应，两边渲染出来的图才能直接对比 */
function testParams(name: string, photo: Photo): { p: EditParameters; o: RenderOptions; level: Level; known: boolean } {
  const p = structuredClone(photo.defaultParams), o = { ...plainOptions }
  let level: Level = 'proxy', known = true
  const mask = (kind: MaskKind, n: string, set: Partial<Mask>, adj: Partial<Mask['adj']>): Mask => {
    const m = { ...defaults.mask(kind, n), ...set }
    Object.assign(m.adj, adj)
    return m
  }
  const clone = { ...defaults.spot({ x: 0.5, y: 0.5 }, { x: 0.62, y: 0.5 }), radius: 0.08, heal: false }
  const heal = { ...defaults.spot({ x: 0.3, y: 0.3 }, { x: 0.3, y: 0.5 }), radius: 0.06, heal: true }
  switch (name) {
    case 'identity': break
    case 'tone':
      Object.assign(p.light, { exposure: 0.4, contrast: 0.3, highlights: -0.6, shadows: 0.6, whites: 0.2, blacks: -0.2 })
      Object.assign(p.color, { vibrance: 0.5, temperature: 0.3 }); break
    case 'curves':
      p.curves.master = [{ x: 0, y: 0 }, { x: 0.25, y: 0.15 }, { x: 0.75, y: 0.85 }, { x: 1, y: 1 }]
      p.curves.blue = [{ x: 0, y: 0.15 }, { x: 1, y: 0.85 }]; break
    case 'hsl': p.hsl.hue[5] = 1; p.hsl.sat[5] = 0.6; p.hsl.sat[0] = -1; p.hsl.lum[3] = 0.5; break
    case 'bw': p.bw.enabled = true; p.bw.mix[5] = -0.8; p.light.contrast = 0.3; break
    case 'grade':
      p.grading.shadows = { hue: 0.5, sat: 0.8, lum: 0 }; p.grading.highlights = { hue: 0.08, sat: 0.8, lum: 0 }; p.effects.fade = 0.3; break
    case 'detail': Object.assign(p.detail, { clarity: 0.8, texture: 0.6, dehaze: 0.5, sharpen: 0.7, noiseReduction: 0.3 }); break
    case 'effects': Object.assign(p.effects, { vignette: -0.7, grain: 0.8, grainSize: 0.6, glow: 0.5 }); break
    case 'optics': p.optics = { distortion: 0.8, caRed: 1, caBlue: -1, lensVignette: 0.5 }; break
    case 'geometry': p.geometry = constrainCrop({ ...p.geometry, straighten: 12, perspV: 0.4 }, photo.fullSize); break
    case 'rotate':
      p.geometry = { ...flip(rotateQuarter(p.geometry, true), true), cropSize: { width: 0.6, height: 0.5 }, cropCenter: { x: 0.4, y: 0.4 } }; break
    case 'uncropped': p.geometry = constrainCrop({ ...p.geometry, straighten: 12 }, photo.fullSize); o.uncropped = true; break
    case 'masks':
      p.masks = [
        mask('linear', 'L', {}, { exposure: -1.5, saturation: 0.5 }),
        mask('radial', 'R', { center: { x: 0.7, y: 0.6 }, angle: 0.5 }, { exposure: 1.2 }),
        mask('brush', 'B', { strokes: [{ ...defaults.stroke(), points: [{ x: 0.1, y: 0.8 }, { x: 0.3, y: 0.9 }, { x: 0.5, y: 0.8 }], radius: 0.06 }] }, { saturation: -1 }),
        mask('luminance', 'Lum', { lumLo: 0.7, lumHi: 1 }, { temperature: 1 }),
      ]; break
    case 'overlay': {
      const m = mask('radial', 'R', { center: { x: 0.3, y: 0.3 }, angle: 0.5 }, {})
      p.masks = [m]; o.overlayMask = m.id; break
    }
    case 'subject': p.masks = [mask('subject', 'S', { invert: true }, { saturation: -1, exposure: -1 })]; break
    case 'spots': p.spots = [clone, heal]; break
    case 'spot_clone': p.spots = [clone]; break
    case 'spot_heal': p.spots = [heal]; break
    case 'peaking': o.preview = 'peaking'; break
    case 'false': o.preview = 'falseColor'; break
    case 'clip': p.light.exposure = 1.5; o.clipHi = true; o.clipLo = true; break
    case 'full': level = 'full'; p.light.contrast = 0.2; p.detail.sharpen = 0.5; break
    default:
      if (name.startsWith('lut:')) p.lut.path = name.slice(4); else known = false
  }
  return { p, o, level, known }
}

/** 不显示界面，直接跑一遍渲染管线并写出图片（自动化测试用）。返回进程的退出码 */
export async function runHeadless(engine: Engine, api: LatentAPI, job: { input: string; output: string; test: string }, maxEdge = 1100): Promise<number> {
  const log = (s: string) => api.test.log(s)
  let info
  try { info = await api.photo.open(job.input) }
  catch { await log(`cannot open ${job.input}`); return 1 }
  const photo = engine.createPhoto(info, level => api.photo.pixels(info.path, level))
  await photo.load('proxy')
  const { width, height } = info, scale = Math.min(1, 3072 / Math.max(width, height))
  await log(`opened: raw=${info.isRAW} size=${width}x${height} proxyScale=${Number.isInteger(scale) ? scale.toFixed(1) : scale}`)

  async function render(test: string, output: string, edge = maxEdge): Promise<number> {
    const { p, o, level, known } = testParams(test, photo)
    if (!known) await log(`unknown test ${test}`)
    if (test === 'subject') {
      photo.subject = await api.photo.subject(info!.path)
      await log(`subject detected: ${!!photo.subject}`)
    }
    if (p.lut.path) {
      engine.setLUT(p.lut.path, await api.photo.lut(p.lut.path))
      await log(`lut parsed: ${engine.hasLUT(p.lut.path)}`)
    }
    const t0 = performance.now(), g = resolveGeometry(p.geometry, photo.fullSize), size = o.uncropped ? g.displaySize : g.outputSize
    const image = await engine.image(photo, p, level, edge, o)
    await log(`rendered ${test} -> ${image.width}x${image.height} (out ${Math.trunc(size.width)}x${Math.trunc(size.height)}) in ${Math.round(performance.now() - t0)} ms`)
    const sc = await engine.scopes(photo, p)
    if (sc) await log(`clipHi=${sc.clipHi.toFixed(3)} clipLo=${sc.clipLo.toFixed(3)}`)
    const c = new OffscreenCanvas(image.width, image.height)
    c.getContext('2d')!.putImageData(image, 0, 0)
    const blob = await c.convertToBlob({ type: /\.png$/i.test(output) ? 'image/png' : 'image/jpeg', quality: 0.85 })
    await api.test.writeFile(output, new Uint8Array(await blob.arrayBuffer()))
    return 0
  }

  async function exportFile(test: string): Promise<number> {
    const p = structuredClone(photo.defaultParams)
    p.light.contrast = 0.2
    const ext = /\.(\w+)$/.exec(job.output)?.[1].toLowerCase(), size = engine.exportSize(photo, p)
    const settings = { ...defaultExport, scale: Number(test.split(':')[1]) || 0.5,      // export:<比例>
      format: ({ png: 'png', tif: 'tiff', tiff: 'tiff', avif: 'avif' } as Record<string, ExportFormat>)[ext ?? ''] ?? 'jpeg' }
    const id = await api.export.begin({ source: info!.path, ...size, settings, target: { kind: 'file', path: job.output } })
    try {
      await engine.exportRows(photo, p, settings, rows => api.export.write(id, rows))
      await api.export.finish(id)
    } catch (e) { await api.export.abort(id); throw e }
    await log('exported')
    return 0
  }

  try {
    if (job.test.startsWith('export')) return await exportFile(job.test)
    if (job.test !== 'all') return await render(job.test, job.output)
    // 分隔符沿用传进来的路径，Windows 和 macOS 上都对
    const join = (dir: string, name: string) => dir.replace(/[\\/]+$/, '') + (dir.includes('\\') ? '\\' : '/') + name
    // 全部渲染是为了和 macOS 版逐像素对比，不缩小
    for (const n of names) await render(n, join(job.output, n + '.png'), Infinity)
    const cube = join(job.input.replace(/[\\/][^\\/]*$/, ''), 'teal-orange.cube')
    if (await api.photo.lut(cube)) await render('lut:' + cube, join(job.output, 'lut.png'), Infinity)
    return 0
  } catch (e) { await log(`failed: ${e instanceof Error ? e.message : e}`); return 1 }
  finally { photo.dispose() }
}

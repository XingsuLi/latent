// 数值基准 golden.json 由 macOS 版（Swift）导出，这里保证两个平台的几何与曲线计算结果一致。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { adoptLook, clone, defaults, normalize, same, type GeometryParams } from '../../src/shared/params.ts'
import { constrainCrop, cropFits, flip, mat3, maximizeCrop, resolveGeometry, rotateQuarter } from '../../src/shared/geometry.ts'
import { curveLUT } from '../../src/shared/curve.ts'
import { asShotWhite, rawGain, rawTone, temperatureToXY, wbGain, xyToTemperature, type RawInfo } from '../../src/shared/color.ts'

const golden = JSON.parse(readFileSync(new URL('../fixtures/golden.json', import.meta.url), 'utf8'))

function close(a: unknown, b: unknown, eps: number, where: string): void {
  if (typeof a === 'number' && typeof b === 'number') {
    assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${where}: ${a} ≠ ${b}`)
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) close((a as any)[k], (b as any)[k], eps, `${where}.${k}`)
  } else assert.equal(a, b, where)
}

test('几何：与 macOS 版一致', () => {
  golden.geometry.forEach((c: any, i: number) => {
    const p: GeometryParams = c.params, s = c.size, r = resolveGeometry(p, s), at = (n: string) => `#${i} ${n}`
    close(r.toOutput, c.toOutput, 1e-7, at('toOutput'))
    close(r.toDisplay, c.toDisplay, 1e-7, at('toDisplay'))
    close(mat3.inverse(r.toOutput), c.inverse, 1e-7, at('inverse'))
    close([r.displaySize.width, r.displaySize.height], c.display, 1e-9, at('display'))
    close([r.cropRect.x, r.cropRect.y, r.cropRect.width, r.cropRect.height], c.crop, 1e-9, at('crop'))
    assert.equal(r.isIdentity, c.identity, at('identity'))
    assert.equal(cropFits(p, s), c.fits, at('fits'))
    close(constrainCrop(p, s), c.constrain, 1e-6, at('constrain'))
    close(maximizeCrop(p, s, p.aspect), c.maximize, 1e-6, at('maximize'))
    close(rotateQuarter(p, true), c.cw, 1e-9, at('cw'))
    close(rotateQuarter(p, false), c.ccw, 1e-9, at('ccw'))
    close(flip(p, true), c.flipH, 1e-9, at('flipH'))
    close(flip(p, false), c.flipV, 1e-9, at('flipV'))
  })
})

test('几何：默认参数是恒等变换', () => {
  assert.equal(resolveGeometry(defaults.geometry(), { width: 3000, height: 2000 }).isIdentity, true)
})

test('曲线：与 macOS 版一致', () => {
  golden.curves.forEach((c: any, i: number) => close([...curveLUT(c.curves, 64)], c.lut, 1e-5, `curve ${i}`))
})

test('参数：比较、克隆与风格粘贴', () => {
  const a = defaults.params(), b = clone(a)
  assert.ok(same(a, b))
  b.light.exposure = 1
  b.geometry.straighten = 5
  b.masks.push(defaults.mask('radial', 'R'))
  assert.ok(!same(a, b))
  const c = adoptLook(a, b)
  assert.equal(c.light.exposure, 1)
  assert.equal(c.geometry.straighten, 0)
  assert.equal(c.masks.length, 0)
  b.light.exposure = 3
  assert.equal(c.light.exposure, 1, '粘贴出来的参数不能与来源共享引用')
})

test('参数：读取残缺或损坏的存档', () => {
  assert.ok(same(normalize(null), defaults.params()))
  const p = normalize({ light: { exposure: 1.5, contrast: 'x' }, hsl: { hue: [1, 2] }, curves: { master: [{ x: 0, y: 0 }] },
    masks: [{ kind: 'radial', rx: 0.3 }, { kind: '不存在' }, null], spots: [{ center: { x: 0.1, y: 0.2 } }], geometry: { aspect: 1.5 } })
  assert.equal(p.light.exposure, 1.5)
  assert.equal(p.light.contrast, 0)
  assert.equal(p.hsl.hue.length, 8)
  assert.equal(p.curves.master.length, 2)
  assert.equal(p.masks.length, 1)
  assert.equal(p.masks[0].rx, 0.3)
  assert.equal(p.spots.length, 0)
  assert.equal(p.geometry.aspect, 1.5)
  const full = defaults.params()
  full.masks = [{ ...defaults.mask('brush', 'B'), strokes: [{ ...defaults.stroke(), points: [{ x: 0.1, y: 0.2 }] }] }]
  full.spots = [defaults.spot({ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 })]
  full.lut.path = 'C:\\a.cube'
  assert.ok(same(normalize(JSON.parse(JSON.stringify(full))), full), '完整的存档原样读回')
})

test('色温：与 xy 互逆', () => {
  for (const T of [2500, 3200, 4500, 5500, 6500, 9000, 15000]) for (const t of [-60, 0, 40]) {
    const { x, y } = temperatureToXY(T, t), back = xyToTemperature(x, y)
    assert.ok(Math.abs(back.temp / T - 1) < 0.02, `${T}/${t} → ${back.temp}`)
    assert.ok(Math.abs(back.tint - t) < 2, `${T}/${t} → ${back.tint}`)
  }
  const d65 = xyToTemperature(0.3127, 0.3290)
  assert.ok(Math.abs(d65.temp - 6500) < 80, `D65 = ${d65.temp}`)
})

test('RAW 白平衡：滑块方向正确且中性灰亮度不变', () => {
  const base = { camToSRGB: [1.9125, -1.0587, 0.1461, -0.2249, 1.6466, -0.4217, 0.0099, -0.5093, 1.4994],
    daylightMul: [2.2195, 1, 1.4224] as [number, number, number], cameraMul: [2.2195, 1, 1.4224] as [number, number, number] }
  const w = asShotWhite(base)
  assert.ok(Math.abs(w.temp - 6500) < 150, `拍摄色温 ${w.temp}`)
  const raw: RawInfo = { ...base, whiteLevel: 0.45, baseGain: 1.5, asShotTemp: w.temp, asShotTint: w.tint }
  assert.deepEqual(rawGain(raw, { temperature: 0, tint: 0 }), [1, 1, 1])
  const warm = rawGain(raw, { temperature: 0.5, tint: 0 }), cool = rawGain(raw, { temperature: -0.5, tint: 0 })
  assert.ok(warm[0] > warm[2], '往右拖变暖'); assert.ok(cool[0] < cool[2], '往左拖变冷')
  const magenta = rawGain(raw, { temperature: 0, tint: 0.5 })
  assert.ok(magenta[1] < Math.min(magenta[0], magenta[2]), '色调往右偏洋红')
  for (const g of [warm, cool, magenta]) {
    const m = base.camToSRGB, l = 0.2126 * (m[0] * g[0] + m[1] * g[1] + m[2] * g[2]) + 0.7152 * (m[3] * g[0] + m[4] * g[1] + m[5] * g[2])
      + 0.0722 * (m[6] * g[0] + m[7] * g[1] + m[8] * g[2])
    assert.ok(Math.abs(l - 1) < 1e-6)
  }
  const g = wbGain(0.5, 0, 0)
  assert.ok(Math.abs(0.2126 * g[0] + 0.7152 * g[1] + 0.0722 * g[2] - 1) < 1e-9)
})

test('RAW 影调曲线：单调、零点不动、传感器白映射到 1', () => {
  const p = { boost: 1, boostShadow: 1, edr: 0 }
  assert.equal(rawTone(0, p, 1.6), 0)
  assert.ok(Math.abs(rawTone(1.6, p, 1.6) - 1) < 1e-9)
  for (const boostShadow of [0, 1, 2]) for (const boost of [0, 0.5, 1]) {
    let last = -1
    for (let x = 0; x <= 4; x += 0.005) {
      const y = rawTone(x, { boost, boostShadow, edr: 0.5 }, 1.6)
      assert.ok(y >= last - 1e-9, `boost ${boost} shadow ${boostShadow} x ${x}`); last = y
    }
  }
})

// ICC 配置文件：读出"基色矩阵 + 传递曲线"型的，自己做转换（精度高，也不会被 sRGB 裁掉饱和的颜色）；
// 导出用的 sRGB / Display P3 / Adobe RGB 配置文件直接在这里生成。
import { mat3, type Mat3 } from '../../shared/geometry.ts'
import { adobeToXYZ, p3ToXYZ, srgbToXYZ, srgbToP3 } from '../../shared/color.ts'
import type { ExportColorSpace } from '../../shared/api.ts'

/** Bradford 色适应：D65 → ICC 连接空间用的 D50 */
const d65ToD50: Mat3 = [1.0478112, 0.0228866, -0.0501270, 0.0295424, 0.9904844, -0.0170491, -0.0092345, 0.0150436, 0.7521316]
const srgbD50 = mat3.mul(d65ToD50, srgbToXYZ), p3D50 = mat3.mul(d65ToD50, p3ToXYZ), adobeD50 = mat3.mul(d65ToD50, adobeToXYZ)
const adobeGamma = 563 / 256

export const decodeSRGB = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
export const encodeSRGB = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055

type Curve = (v: number) => number
export interface Profile {
  name: string
  /** 三个通道的传递曲线和到线性 Display P3 的矩阵；null = 查找表型或 CMYK，要交给完整的色彩管理引擎 */
  convert: { curves: [Curve, Curve, Curve]; toP3: Mat3 } | null
  isSRGB: boolean
  gray: boolean
}
const near = (a: readonly number[], b: readonly number[], eps: number) => a.every((v, i) => Math.abs(v - b[i]) < eps)
/** 按编码后的值比较。留 1% 的余量是因为精简版配置文件只用几个点近似这条曲线；纯 2.2 次方的曲线在暗部差得更多，不会被误认。 */
const isSRGBCurve = (f: Curve) => [0.05, 0.1, 0.25, 0.5, 0.75, 0.95].every(v => Math.abs(encodeSRGB(f(v)) - v) < 0.01)

function make(name: string, curves: [Curve, Curve, Curve], toXYZ50: Mat3, gray = false): Profile {
  // 配置文件里的数只有 16 位小数，矩阵和曲线与标准值几乎重合时就按标准值算，P3 → P3 才能一个数都不差
  const toP3 = near(toXYZ50, p3D50, 0.002) ? mat3.identity : near(toXYZ50, srgbD50, 0.002) ? srgbToP3 : mat3.mul(mat3.inverse(p3D50), toXYZ50)
  const c = curves.map(f => isSRGBCurve(f) ? decodeSRGB : f) as [Curve, Curve, Curve]
  return { name, convert: { curves: c, toP3 }, isSRGB: toP3 === srgbToP3 && c.every(f => f === decodeSRGB), gray }
}
export const srgbProfile = make('sRGB IEC61966-2.1', [decodeSRGB, decodeSRGB, decodeSRGB], srgbD50)
export const p3Profile = make('Display P3', [decodeSRGB, decodeSRGB, decodeSRGB], p3D50)
const adobeCurve: Curve = v => v ** adobeGamma
export const adobeProfile = make('Adobe RGB (1998)', [adobeCurve, adobeCurve, adobeCurve], adobeD50)

export function parseICC(d: Buffer): Profile | null {
  try {
    if (d.toString('latin1', 36, 40) !== 'acsp') return null
    const tags = new Map<string, Buffer>()
    for (let i = 0, n = d.readUInt32BE(128); i < n; i++) {
      const p = 132 + i * 12, at = d.readUInt32BE(p + 4)
      tags.set(d.toString('latin1', p, p + 4), d.subarray(at, at + d.readUInt32BE(p + 8)))
    }
    const name = description(tags.get('desc')) || '未命名配置文件', space = d.toString('latin1', 16, 20)
    const xyz = ['rXYZ', 'gXYZ', 'bXYZ'].map(k => tags.get(k)), trc = ['rTRC', 'gTRC', 'bTRC'].map(k => curve(tags.get(k)))
    const k = curve(tags.get('kTRC'))
    if (space === 'GRAY' && k) return make(name, [k, k, k], srgbD50, true)    // 读成 R=G=B，用哪种基色都是中性灰
    if (space === 'RGB ' && xyz.every(x => !!x) && trc.every(c => !!c)) {
      const c = xyz.map(x => [8, 12, 16].map(o => x!.readInt32BE(o) / 65536))
      return make(name, trc as [Curve, Curve, Curve], [0, 1, 2].flatMap(i => c.map(v => v[i])) as Mat3)
    }
    return { name, convert: null, isSRGB: false, gray: false }
  } catch { return null }
}

function description(t: Buffer | undefined): string {
  if (!t) return ''
  const type = t.toString('latin1', 0, 4)
  if (type === 'desc') return t.toString('latin1', 12, 12 + t.readUInt32BE(8)).replace(/\0[^]*$/, '').trim()
  if (type !== 'mluc') return ''
  const s = Buffer.from(t.subarray(t.readUInt32BE(24), t.readUInt32BE(24) + (t.readUInt32BE(20) & ~1)))
  return s.swap16().toString('utf16le').replace(/\0[^]*$/, '').trim()
}

function curve(t: Buffer | undefined): Curve | null {
  if (!t) return null
  const type = t.toString('latin1', 0, 4)
  if (type === 'curv') {
    const n = t.readUInt32BE(8)
    if (n === 0) return v => v
    if (n === 1) { const g = t.readUInt16BE(12) / 256; return v => v ** g }
    const table = Array.from({ length: n }, (_, i) => t.readUInt16BE(12 + i * 2) / 65535)
    return v => { const x = Math.min(Math.max(v, 0), 1) * (n - 1), i = Math.min(Math.floor(x), n - 2); return table[i] + (table[i + 1] - table[i]) * (x - i) }
  }
  if (type !== 'para') return null
  const kind = t.readUInt16BE(8), p = Array.from({ length: [1, 3, 4, 5, 7][kind] }, (_, i) => t.readInt32BE(12 + i * 4) / 65536)
  const [g, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = p
  switch (kind) {
    case 0: return v => v ** g
    case 1: return v => v >= -b / a ? (a * v + b) ** g : 0
    case 2: return v => v >= -b / a ? (a * v + b) ** g + c : c
    case 3: return v => v >= d ? (a * v + b) ** g : c * v
    default: return v => v >= d ? (a * v + b) ** g + e : c * v + f
  }
}

// ---------- 生成 ----------

/** ICC v2：老看图软件和 Windows 自带的色彩管理都认 */
export function buildICC(space: ExportColorSpace): Buffer {
  const [name, m, curve] = space === 'sRGB' ? ['sRGB IEC61966-2.1', srgbD50, null] as const
    : space === 'displayP3' ? ['Display P3', p3D50, null] as const
    : ['Compatible with Adobe RGB (1998)', adobeD50, adobeGamma] as const
  const fixed = (v: number) => { const b = Buffer.alloc(4); b.writeInt32BE(Math.round(v * 65536)); return b }
  const xyz = (x: number, y: number, z: number) => Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), fixed(x), fixed(y), fixed(z)])
  const count = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const values = curve ? [Math.round(curve * 256)] : Array.from({ length: 1024 }, (_, i) => Math.round(decodeSRGB(i / 1023) * 65535))
  const trc = Buffer.concat([Buffer.from('curv\0\0\0\0', 'latin1'), count(values.length), Buffer.from(values.flatMap(v => [v >> 8, v & 255]))])
  const parts: [string, Buffer][] = [
    ['desc', Buffer.concat([Buffer.from('desc\0\0\0\0', 'latin1'), count(name.length + 1), Buffer.from(name + '\0', 'latin1'), Buffer.alloc(78)])],
    ['cprt', Buffer.from('text\0\0\0\0Public Domain\0', 'latin1')],
    ['wtpt', xyz(0.9642, 1, 0.8249)],
    ['rXYZ', xyz(m[0], m[3], m[6])], ['gXYZ', xyz(m[1], m[4], m[7])], ['bXYZ', xyz(m[2], m[5], m[8])],
    ['rTRC', trc], ['gTRC', trc], ['bTRC', trc],
  ]
  const table = Buffer.alloc(4 + parts.length * 12), body: Buffer[] = [], placed = new Map<Buffer, number>()
  table.writeUInt32BE(parts.length)
  let at = 128 + table.length
  parts.forEach(([k, data], i) => {
    if (!placed.has(data)) {                      // 三条曲线相同，只存一份
      const pad = Buffer.alloc(-data.length & 3)
      placed.set(data, at); body.push(data, pad); at += data.length + pad.length
    }
    table.write(k, 4 + i * 12, 'latin1'); table.writeUInt32BE(placed.get(data)!, 8 + i * 12); table.writeUInt32BE(data.length, 12 + i * 12)
  })
  const h = Buffer.alloc(128)
  h.writeUInt32BE(at); h.writeUInt32BE(0x02400000, 8)
  h.write('mntrRGB XYZ ', 12, 'latin1')
  ;[2026, 1, 1].forEach((v, i) => h.writeUInt16BE(v, 24 + i * 2))
  h.write('acsp', 36, 'latin1')
  fixed(0.9642).copy(h, 68); fixed(1).copy(h, 72); fixed(0.8249).copy(h, 76)
  return Buffer.concat([h, table, ...body])
}

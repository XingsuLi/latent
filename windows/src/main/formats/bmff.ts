// HEIC、AVIF、CR3 共用的 ISO 基础媒体格式（一层层嵌套的盒子）。这里只处理用得到的几种盒子。
import type { Bytes } from './bytes.ts'

export interface Box { type: string; start: number; at: number; end: number }   // start 含盒子头，at 是内容起点

export function* boxes(b: Bytes, from: number, to: number): Generator<Box> {
  for (let p = from; p + 8 <= to;) {
    const h = b.read(p, 16)
    if (h.length < 8) return
    let size = h.readUInt32BE(), head = 8
    if (size === 1 && h.length === 16) { size = Number(h.readBigUInt64BE(8)); head = 16 } else if (size === 0) size = to - p
    if (size < head || p + size > to) return
    const type = h.toString('latin1', 4, 8)
    yield { type, start: p, at: p + head + (type === 'uuid' ? 16 : type === 'meta' ? 4 : 0), end: p + size }
    p += size
  }
}

/** 沿着给定的路径往里走，列出最里面一层的所有盒子 */
export function* walk(b: Bytes, path: string[], from = 0, to = b.size): Generator<Box> {
  if (!path.length) return yield* boxes(b, from, to)
  for (const x of boxes(b, from, to)) if (x.type === path[0]) yield* walk(b, path.slice(1), x.at, x.end)
}

interface Loc { id: number; method: number; base: number; extents: [offset: number, length: number][] }

function readLoc(b: Bytes, x: Box): Loc[] {
  const d = b.read(x.at, x.end - x.at), version = d[0]
  const offsetSize = d[4] >> 4, lengthSize = d[4] & 15, baseSize = d[5] >> 4, indexSize = version ? d[5] & 15 : 0
  let p = 6
  const int = (n: number) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + d[p++]; return v }
  const items: Loc[] = []
  for (let n = int(version < 2 ? 2 : 4); n > 0 && p < d.length; n--) {
    const id = int(version < 2 ? 2 : 4), method = version ? int(2) & 15 : 0
    int(2)                                          // data_reference_index，总是 0
    const base = int(baseSize), extents: Loc['extents'] = []
    for (let k = int(2); k > 0 && p < d.length; k--) { int(indexSize); extents.push([int(offsetSize), int(lengthSize)]) }
    items.push({ id, method, base, extents })
  }
  return items
}

/** iinf 里每一项的编号和类型 */
function* itemTypes(b: Bytes, iinf: Box): Generator<[id: number, type: string]> {
  const wide = b.read(iinf.at, 1)[0] > 0
  for (const e of boxes(b, iinf.at + (wide ? 8 : 6), iinf.end)) {
    const d = b.read(e.at, 14)
    if (d[0] === 2) yield [d.readUInt16BE(4), d.toString('latin1', 8, 12)]
    else if (d[0] === 3) yield [d.readUInt32BE(4), d.toString('latin1', 10, 14)]
  }
}

/** HEIC/AVIF 里的 EXIF（去掉开头 4 字节的偏移量，从 TIFF 头开始） */
export function exifItem(b: Bytes): Buffer | null {
  const meta = [...boxes(b, 0, b.size)].find(x => x.type === 'meta')
  if (!meta) return null
  const kids = [...boxes(b, meta.at, meta.end)], iinf = kids.find(x => x.type === 'iinf'), iloc = kids.find(x => x.type === 'iloc'), idat = kids.find(x => x.type === 'idat')
  if (!iinf || !iloc) return null
  const id = [...itemTypes(b, iinf)].find(x => x[1] === 'Exif')?.[0]
  const loc = readLoc(b, iloc).find(x => x.id === id)
  if (!loc || loc.method > 1) return null
  const from = loc.base + (loc.method === 1 ? idat?.at ?? 0 : 0)
  const data = Buffer.concat(loc.extents.map(([o, n]) => b.read(from + o, n)))
  return data.length > 8 ? data.subarray(4 + data.readUInt32BE()) : null
}

/** 图像的色彩描述：嵌入的 ICC 数据，或 nclx 里的基色编号（1 = sRGB，12 = P3，9 = BT.2020） */
export function colorBox(b: Bytes): { icc: Buffer | null; primaries: number | null } {
  let icc: Buffer | null = null, primaries: number | null = null
  for (const x of walk(b, ['meta', 'iprp', 'ipco'])) if (x.type === 'colr') {
    const d = b.read(x.at, x.end - x.at), kind = d.toString('latin1', 0, 4)
    if (kind === 'nclx') primaries ??= d.readUInt16BE(4)
    else if (kind === 'prof' || kind === 'rICC') icc ??= d.subarray(4)
  }
  return { icc, primaries }
}

// ---------- 写 ----------

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), h = Buffer.alloc(8)
  h.writeUInt32BE(body.length + 8); h.write(type, 4, 'latin1')
  return Buffer.concat([h, body])
}
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b }
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b }

/**
 * 给编码器刚生成的 AVIF 标上色彩空间（nclx：基色编号、sRGB 曲线、BT.601 矩阵、全范围），并附上 EXIF。
 * libvips 不写色彩标记，也不能带自己拼的 EXIF，所以在盒子这一层补进去；图像数据不动。
 */
export function tagAVIF(file: Buffer, b: Bytes, primaries: number, exif: Buffer | null): Buffer {
  const meta = [...boxes(b, 0, b.size)].find(x => x.type === 'meta')!, kids = [...boxes(b, meta.at, meta.end)]
  const find = (t: string) => kids.find(x => x.type === t), copy = (x: Box) => file.subarray(x.start, x.end)
  const iinf = find('iinf')!, iref = find('iref'), pitm = find('pitm')!, table = readLoc(b, find('iloc')!), types = [...itemTypes(b, iinf)]
  const primary = file[pitm.at] ? file.readUInt32BE(pitm.at + 4) : file.readUInt16BE(pitm.at + 4)

  const iprp = find('iprp')!, props = [...boxes(b, iprp.at, iprp.end)], ipco = props.find(x => x.type === 'ipco')!, ipma = props.find(x => x.type === 'ipma')!
  const color = box('colr', Buffer.from('nclx'), u16(primaries), u16(13), u16(6), Buffer.from([0x80])), index = [...boxes(b, ipco.at, ipco.end)].length + 1
  // ipma（版本 0）：每项是 编号 u16、属性个数 u8、属性序号 u8…，在主图那一项的末尾加上新属性
  const links: Buffer[] = [file.subarray(ipma.at, ipma.at + 8)]
  for (let p = ipma.at + 8; p < ipma.end;) {
    const id = file.readUInt16BE(p), n = file[p + 2], own = file.subarray(p + 3, p + 3 + n)
    links.push(u16(id), id === primary ? Buffer.from([n + 1, ...own, index]) : Buffer.from([n, ...own]))
    p += 3 + n
  }
  const properties = box('iprp', box('ipco', file.subarray(ipco.at, ipco.end), color), box('ipma', ...links))

  const id = Math.max(...types.map(x => x[0])) + 1, payload = exif && Buffer.concat([u32(0), exif])
  const info = payload ? box('iinf', u32(0), u16(types.length + 1), file.subarray(iinf.at + (file[iinf.at] ? 8 : 6), iinf.end),
    box('infe', Buffer.from([2, 0, 0, 1]), u16(id), u16(0), Buffer.from('Exif\0', 'latin1'))) : copy(iinf)       // 标记成隐藏项
  const refs = [...(iref ? [file.subarray(iref.at, iref.end)] : payload ? [u32(0)] : []), ...(payload ? [box('cdsc', u16(id), u16(1), u16(primary))] : [])]
  const locations = (shift: number, exifAt: number) => {
    const all = table.map(x => ({ ...x, base: x.method ? x.base : x.base + shift }))
    if (payload) all.push({ id, method: 0, base: 0, extents: [[exifAt, payload.length]] })
    return box('iloc', Buffer.from([1, 0, 0, 0, 0x44, 0]), u16(all.length), ...all.flatMap(x =>
      [u16(x.id), u16(x.method), u16(0), u16(x.extents.length), ...x.extents.flatMap(([o, n]) => [u32(x.base + o), u32(n)])]))
  }
  // 位置表里记的是文件偏移，而插进新内容会把后面的数据往后推，所以先按 0 拼一遍算出推了多少
  const build = (shift: number, exifAt: number) => box('meta', file.subarray(meta.at - 4, meta.at), ...kids.filter(x => x !== iref).map(x =>
    x === iinf ? info : x === iprp ? properties : x.type === 'iloc' ? locations(shift, exifAt) : copy(x)), ...(refs.length ? [box('iref', ...refs)] : []))
  const shift = build(0, 0).length - (meta.end - meta.start)
  return Buffer.concat([file.subarray(0, meta.start), build(shift, file.length + shift + 8), file.subarray(meta.end), ...(payload ? [box('mdat', payload)] : [])])
}

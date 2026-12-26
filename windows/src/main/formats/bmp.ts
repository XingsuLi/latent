/** BMP：sharp 的预编译版本不带这个格式。支持不压缩的 1/4/8/16/24/32 位图，返回紧密排列、左上角在前的 RGB(A)。 */
export function decodeBMP(d: Buffer): { width: number; height: number; channels: 3 | 4; data: Buffer } | null {
  const size = d.readUInt32LE(14), old = size === 12
  const width = old ? d.readUInt16LE(18) : d.readInt32LE(18), tall = old ? d.readInt16LE(20) : d.readInt32LE(22), height = Math.abs(tall)
  const bits = d.readUInt16LE(old ? 24 : 28), mode = old ? 0 : d.readUInt32LE(30), start = d.readUInt32LE(10)
  if (width < 1 || height < 1 || ![1, 4, 8, 16, 24, 32].includes(bits) || ![0, 3, 6].includes(mode)) return null
  const stride = Math.ceil(width * bits / 32) * 4
  if (start + stride * (height - 1) + Math.ceil(width * bits / 8) > d.length) return null

  // 16/32 位：每个通道是一段连续的位，位置由掩码给出
  const masks = mode ? [0, 1, 2, 3].map(i => i < 3 || size >= 56 || mode === 6 ? d.readUInt32LE(54 + i * 4) : 0) : bits === 16 ? [0x7c00, 0x3e0, 0x1f, 0] : [0xff0000, 0xff00, 0xff, 0]
  const fields = masks.map(m => { const shift = m ? 31 - Math.clz32(m & -m) : 0; return { shift, max: m >>> shift } })
  const channels = bits >= 16 && bits !== 24 && fields[3].max ? 4 : 3, out = Buffer.alloc(width * height * channels)
  const palette = 14 + size, entry = old ? 3 : 4
  for (let y = 0, o = 0; y < height; y++) {
    const row = start + (tall > 0 ? height - 1 - y : y) * stride
    for (let x = 0; x < width; x++, o += channels) {
      if (bits <= 8) {
        const i = d[row + (x * bits >> 3)] >> (8 - bits - (x * bits & 7)) & ((1 << bits) - 1), p = palette + i * entry
        if (p + 3 > d.length) return null
        out[o] = d[p + 2]; out[o + 1] = d[p + 1]; out[o + 2] = d[p]
      } else if (bits === 24) {
        const p = row + x * 3
        out[o] = d[p + 2]; out[o + 1] = d[p + 1]; out[o + 2] = d[p]
      } else {
        const v = bits === 16 ? d.readUInt16LE(row + x * 2) : d.readUInt32LE(row + x * 4)
        for (let c = 0; c < channels; c++) { const { shift, max } = fields[c]; out[o + c] = max ? Math.round((v >>> shift & max) * 255 / max) : 0 }
      }
    }
  }
  return { width, height, channels, data: out }
}

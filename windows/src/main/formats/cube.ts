/** .cube 三维 LUT。解析规则与 macOS 版的 CubeLUT.load 相同；阶数不设上限，由界面决定要不要降采样。 */
export function parseCube(file: Buffer): { size: number; rgb: Float32Array } | null {
  let size = 0
  const v: number[] = []
  for (const raw of file.toString('utf8').split(/[\r\n]+/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('LUT_3D_SIZE')) {
      size = Number(line.split(/\s+/)[1])
      if (!Number.isInteger(size) || size < 2 || size > 256) return null
    } else if (/^[-.\d]/.test(line)) {
      const p = line.split(/[ \t]+/)
      const [r, g, b] = p.map(Number)
      if (p.length >= 3 && !Number.isNaN(r + g + b)) v.push(r, g, b)
    }
  }
  return size && v.length === size ** 3 * 3 ? { size, rgb: Float32Array.from(v) } : null
}

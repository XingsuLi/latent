import zlib from 'node:zlib'

const chunk = (type: string, data: Buffer) => {
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length); out.write(type, 4, 'latin1'); data.copy(out, 8)
  out.writeUInt32BE(zlib.crc32(out.subarray(4, data.length + 8)), data.length + 8)
  return out
}

/** 在编码好的 PNG 的文件头之后插入 ICC 配置文件和 EXIF，像素数据不动 */
export function tagPNG(png: Buffer, exif: Buffer | null, icc: Buffer, name: string): Buffer {
  const at = 8 + 25       // 签名 + IHDR
  const profile = chunk('iCCP', Buffer.concat([Buffer.from(name.slice(0, 79) + '\0\0', 'latin1'), zlib.deflateSync(icc)]))
  return Buffer.concat([png.subarray(0, at), profile, ...(exif ? [chunk('eXIf', exif)] : []), png.subarray(at)])
}

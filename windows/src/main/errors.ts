/** 可以直接显示给用户的错误 */
export class UserError extends Error {}

const reasons: Record<string, string> = {
  ENOENT: '文件或文件夹不存在', EEXIST: '已有同名文件', ENOTDIR: '路径不是文件夹', EISDIR: '路径是一个文件夹', ENOTEMPTY: '文件夹不是空的',
  EACCES: '没有权限，或文件正被其他程序使用', EPERM: '没有权限，或文件正被其他程序使用', EBUSY: '文件正被其他程序使用',
  ENOSPC: '磁盘空间不足', EROFS: '磁盘是只读的', ENAMETOOLONG: '路径太长', EMFILE: '打开的文件太多', EIO: '读写磁盘时出错，设备可能已断开',
  ENXIO: '设备已断开', ENODEV: '设备已断开', ETIMEDOUT: '连接超时', UNKNOWN: '读写磁盘时出错，设备可能已断开',
}
/** 系统错误换成中文说明；认不出来的把原文附在后面，方便反馈问题 */
export function describe(e: unknown): string {
  if (e instanceof UserError) return e.message
  const { code, message } = (e ?? {}) as { code?: string; message?: string }
  return (code && reasons[code]) || `发生了意外的错误（${message ?? e}）`
}

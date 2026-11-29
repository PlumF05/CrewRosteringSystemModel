/**
 * 文件访问封装（2026-09-13，Tauri 桌面化阶段）：
 * 同一套业务代码在两种环境下自适应——
 *   • Tauri（Windows 桌面）：导入/导出走**系统文件对话框**（plugin-dialog + plugin-fs）；
 *   • 普通浏览器：返回 null/false，由调用方回退到原有流程（<input type="file"> / 浏览器下载）。
 *
 * 环境检测：Tauri v2 WebView 中存在 `__TAURI_INTERNALS__`（注入于页面脚本之前）。
 * 插件 JS 包按需动态 import，避免浏览器端加载无关代码。
 */
export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

const XLSX_FILTER = [{ name: 'Excel 工作簿', extensions: ['xlsx'] }]

/**
 * Tauri：弹出系统「另存为」对话框并把 xlsx 二进制写入所选路径。
 * @returns true=已保存；false=用户取消或非 Tauri 环境（调用方走浏览器下载回退）
 */
export async function saveXlsx(fileName: string, data: Uint8Array): Promise<boolean> {
  return saveWithFilter(fileName, data, XLSX_FILTER)
}

/** JSON 备份与 Excel 使用各自的扩展名，避免原生对话框保存成 .xlsx。 */
export async function saveJson(fileName: string, data: Uint8Array): Promise<boolean> {
  return saveWithFilter(fileName, data, [{ name: 'JSON 备份', extensions: ['json'] }])
}

async function saveWithFilter(fileName: string, data: Uint8Array, filters: Array<{ name: string; extensions: string[] }>): Promise<boolean> {
  if (!isTauri) return false
  const { save } = await import('@tauri-apps/plugin-dialog')
  const { writeFile } = await import('@tauri-apps/plugin-fs')
  const path = await save({
    defaultPath: fileName,
    filters,
  })
  if (!path) return false
  await writeFile(path, data)
  return true
}

export interface PickedFile {
  /** 文件名（不含路径），用于展示与日志 */
  name: string
  data: Uint8Array
}

export interface PickedFileSource {
  name: string
  read: () => Promise<Uint8Array>
}

async function pickXlsxSources(multiple: boolean): Promise<PickedFileSource[] | null> {
  if (!isTauri) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const { readFile } = await import('@tauri-apps/plugin-fs')
  const picked = await open({ multiple, filters: XLSX_FILTER })
  if (picked === null || (!multiple && typeof picked !== 'string')) return null
  const paths = Array.isArray(picked) ? picked : [picked]
  return paths.map(path => ({ name: path.split(/[\\/]/).pop() ?? path, read: () => readFile(path) }))
}

async function readPickedFile(source: PickedFileSource): Promise<PickedFile> {
  return { name: source.name, data: await source.read() }
}

/**
 * Tauri：弹出系统「打开」对话框并读取所选 xlsx。
 * @returns 所选文件；null=用户取消或非 Tauri 环境（调用方走 <input type="file"> 回退）
 */
export async function openXlsx(): Promise<PickedFile | null> {
  const source = (await pickXlsxSources(false))?.[0]
  return source ? readPickedFile(source) : null
}

/**
 * Tauri：弹出系统「打开」对话框并读取**多个** xlsx（S2 批量导入，FE-05）。
 * lazy=true 时只返回读取器，批量服务可在数量校验后逐项读取；无参数保留已读取结果。
 * @returns 所选文件数组；null=用户取消或非 Tauri 环境（调用方走 <input multiple> 回退）
 */
export function openXlsxMultiple(options: { lazy: true }): Promise<PickedFileSource[] | null>
export function openXlsxMultiple(options?: { lazy?: false }): Promise<PickedFile[] | null>
export async function openXlsxMultiple(options: { lazy?: boolean } = {}): Promise<Array<PickedFile | PickedFileSource> | null> {
  const sources = await pickXlsxSources(true)
  if (!sources || options.lazy) return sources
  const out: PickedFile[] = []
  for (const source of sources) out.push(await readPickedFile(source))
  return out
}

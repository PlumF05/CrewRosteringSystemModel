import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { save, writeFile } = vi.hoisted(() => ({ save: vi.fn(), writeFile: vi.fn() }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ save }))
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} })
})
afterEach(() => vi.unstubAllGlobals())

describe('原生文件保存', () => {
  it('备份另存为使用 JSON 筛选器，并写入用户实际选择的路径', async () => {
    const { saveJson: saveBackup } = await import('./fileAccess')
    save.mockResolvedValue('D:\\audit\\backup.json')
    const bytes = new TextEncoder().encode('{"formatVersion":1}')
    expect(await saveBackup('backup.json', bytes)).toBe(true)
    expect(save).toHaveBeenCalledWith({ defaultPath: 'backup.json', filters: [{ name: 'JSON 备份', extensions: ['json'] }] })
    expect(writeFile).toHaveBeenCalledWith('D:\\audit\\backup.json', bytes)
  })

  it('取消保存不写文件，不报告成功', async () => {
    const { saveXlsx } = await import('./fileAccess')
    save.mockResolvedValue(null)
    expect(await saveXlsx('schedule.xlsx', new Uint8Array())).toBe(false)
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('浏览器模式交给调用方下载，不调用原生 API', async () => {
    vi.stubGlobal('window', {})
    const { saveXlsx } = await import('./fileAccess')
    expect(await saveXlsx('schedule.xlsx', new Uint8Array())).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { save, writeFile, open, readFile } = vi.hoisted(() => ({ save: vi.fn(), writeFile: vi.fn(), open: vi.fn(), readFile: vi.fn() }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ save, open }))
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile, readFile }))

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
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

describe('原生文件选择', () => {
  it('单选使用 Excel 筛选器，取消后不读取文件', async () => {
    const { openXlsx } = await import('./fileAccess')
    const selected = 'D:\\synthetic\\A.xlsx'
    const bytes = new Uint8Array([1, 2])
    open.mockResolvedValueOnce(selected).mockResolvedValueOnce(null)
    readFile.mockResolvedValue(bytes)

    expect(await openXlsx()).toEqual({ name: 'A.xlsx', data: bytes })
    expect(await openXlsx()).toBeNull()
    expect(open).toHaveBeenCalledWith({ multiple: false, filters: [{ name: 'Excel 工作簿', extensions: ['xlsx'] }] })
    expect(readFile).toHaveBeenCalledExactlyOnceWith(selected)
  })
  it('惰性模式选择后不读取文件，仅在对应读取器执行时访问所选路径', async () => {
    const { openXlsxMultiple } = await import('./fileAccess')
    open.mockResolvedValue(['D:\\synthetic\\A.xlsx', 'D:\\synthetic\\B.xlsx'])
    const bytes = new Uint8Array([1, 2])
    readFile.mockResolvedValue(bytes)
    const files = await openXlsxMultiple({ lazy: true })
    expect(files?.map(file => file.name)).toEqual(['A.xlsx', 'B.xlsx'])
    expect(readFile).not.toHaveBeenCalled()
    expect(await files![0].read()).toEqual(bytes)
    expect(readFile).toHaveBeenCalledExactlyOnceWith('D:\\synthetic\\A.xlsx')
  })

  it('某个桌面文件读失败不在选择阶段中断，也不阻止其他文件读取', async () => {
    const { openXlsxMultiple } = await import('./fileAccess')
    open.mockResolvedValue(['D:\\synthetic\\bad.xlsx', 'D:\\synthetic\\good.xlsx'])
    readFile.mockRejectedValueOnce(new Error('合成读盘失败')).mockResolvedValueOnce(new Uint8Array([3]))
    const files = await openXlsxMultiple({ lazy: true })
    await expect(files![0].read()).rejects.toThrow('合成读盘失败')
    expect(await files![1].read()).toEqual(new Uint8Array([3]))
    expect(readFile.mock.calls.map(([path]) => path)).toEqual(['D:\\synthetic\\bad.xlsx', 'D:\\synthetic\\good.xlsx'])
  })

  it('无参数调用保留原来的已读取文件结果', async () => {
    const { openXlsxMultiple } = await import('./fileAccess')
    open.mockResolvedValue('D:\\synthetic\\A.xlsx')
    const bytes = new Uint8Array([1])
    readFile.mockResolvedValue(bytes)
    expect(await openXlsxMultiple()).toEqual([{ name: 'A.xlsx', data: bytes }])
  })
})

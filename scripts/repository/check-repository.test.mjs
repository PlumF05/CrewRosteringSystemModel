import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import XLSX from 'xlsx-js-style'
import { checkPath, scanContent, scanFixture, scanRepository, scanWorkbook } from './check-repository.mjs'

test('explicit sensitive patterns report only locations and categories', () => {
  const token = ['ghp_', 'A'.repeat(30)].join('')
  const privateHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')
  const profile = ['C:', 'Users', 'synthetic-person', 'config'].join('\\')
  const credentialUrl = ['https://synthetic:', 'generated-password', '@example.invalid'].join('')
  const findings = scanContent([token, privateHeader, profile, credentialUrl].join('\n'), 'example.txt')
  assert.deepEqual(findings.map(item => [item.line, item.category]), [
    [1, 'github-token'], [2, 'private-key'], [3, 'user-profile-path'], [4, 'password-url'],
  ])
  assert.equal(JSON.stringify(findings).includes(token), false)
  assert.equal(JSON.stringify(findings).includes('generated-password'), false)
  assert.equal(scanContent(['npm_', 'A'.repeat(30)].join(''), 'example.txt')[0].category, 'npm-token')
  assert.deepEqual(scanContent('C:\\Users\\<user>\\project\n13800000001', 'example.txt'), [])
  assert.equal(scanContent(JSON.stringify(['C:', 'Users', 'synthetic-person'].join('\\')), 'example.json')[0].category, 'user-profile-path')
})

test('publication paths and regression identities use explicit allowlists', () => {
  for (const file of ['.env.local', 'backup-20261103.json', 'local.sqlite', 'id_ed25519', 'samples/extra.xlsx']) {
    assert.ok(checkPath(file).length, file)
  }
  assert.deepEqual(checkPath('samples/示例学生A.xlsx'), [])
  assert.deepEqual(checkPath('.env.example'), [])
  assert.deepEqual(scanFixture(JSON.stringify({ assistants: [{ id: 9, name: '示例学生A', studentNo: '2026000001' }] })), [])
  assert.equal(scanFixture(JSON.stringify({ assistants: [{ id: 1, name: '未脱敏占位人员', studentNo: 'unexpected' }] }))[0].category, 'fixture-identity')
})

test('workbook author and phone checks run in memory without exporting fixtures', () => {
  const workbook = XLSX.utils.book_new()
  const syntheticPhone = ['139', '0000', '0000'].join('')
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[syntheticPhone]]), 'Example')
  workbook.Props = { Author: 'Synthetic Person' }
  const findings = scanWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), 'samples/示例学生A.xlsx')
  assert.ok(findings.some(item => item.category === 'workbook-author'))
  assert.ok(findings.some(item => item.category === 'workbook-phone'))
  assert.equal(JSON.stringify(findings).includes(syntheticPhone), false)
  workbook.Props = { Author: 'SheetJS' }
  workbook.Sheets.Example.A1.v = '13800000001'
  assert.deepEqual(scanWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), 'samples/示例学生A.xlsx'), [])
  workbook.Sheets.Example.D4 = { t: 's', v: '非规范的学生标识' }
  workbook.Sheets.Example['!ref'] = 'A1:D4'
  assert.ok(scanWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), 'samples/示例学生C.xlsx')
    .some(item => item.category === 'workbook-extra-identity'))
})

test('--staged reads index blobs even when worktree content is different', async () => {
  const prefix = 'crsm-repo-check-'
  const directory = await mkdtemp(path.join(tmpdir(), prefix))
  const git = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' })
  const file = path.join(directory, 'example.txt')
  const token = ['github_pat_', 'A'.repeat(30)].join('')
  try {
    git('init', '--quiet')
    await writeFile(file, 'safe example')
    git('add', '--', 'example.txt')
    await writeFile(file, token)
    assert.deepEqual((await scanRepository({ cwd: directory, staged: true })).issues, [])
    assert.equal((await scanRepository({ cwd: directory })).issues[0].category, 'github-token')
    git('add', '--', 'example.txt')
    git('-c', 'user.name=Repository Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
      '-c', `core.hooksPath=${path.join(directory, 'no-hooks')}`, 'commit', '--quiet', '-m', 'Synthetic index fixture')
    await writeFile(path.join(directory, 'another.txt'), 'another safe file')
    git('add', '--', 'another.txt') // the sensitive index file is now unchanged relative to HEAD
    await writeFile(file, 'safe worktree')
    assert.equal((await scanRepository({ cwd: directory, staged: true })).issues[0].category, 'github-token')
    assert.deepEqual((await scanRepository({ cwd: directory })).issues, [])
  } finally {
    const resolved = await realpath(directory)
    const tempRoot = await realpath(tmpdir())
    if (path.dirname(resolved).toLowerCase() !== tempRoot.toLowerCase() || !path.basename(resolved).startsWith(prefix)) {
      throw new Error('Refusing to clean an unexpected test directory')
    }
    await rm(resolved, { recursive: true, force: true })
  }
})

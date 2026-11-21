/** Publication guard for explicit repository patterns, not a history scan or complete DLP audit. */
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import XLSX from 'xlsx-js-style'

const runFile = promisify(execFile)
const sampleStudents = new Map([
  ['A', '2026000001'], ['B', '2026000002'], ['C', '2026000003'],
])
const samplePaths = new Set([...sampleStudents.keys()].map(letter => `samples/示例学生${letter}.xlsx`))
const testPhones = new Set(['13800000001', '13800000002'])
const fixturePath = 'src/algorithms/__fixtures__/regression-3assistants.json'

const issue = (file, line, category) => ({ file, line, category })
const normalizePath = file => file.replaceAll('\\', '/')

export function checkPath(file) {
  file = normalizePath(file)
  const base = path.posix.basename(file)
  const lower = file.toLowerCase()
  if (file.split('/').includes('..') || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return [issue(file, 1, 'unsafe-path')]
  if (/^\.env(?:\.|$)/i.test(base) && base !== '.env.example') return [issue(file, 1, 'environment-file')]
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(base) || /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base)) {
    return [issue(file, 1, 'key-file')]
  }
  if (/\.(?:db|sqlite|sqlite3|sql|dump|bak)$/i.test(base) || /backup(?:[-_.].*)?\.json$/i.test(base)) {
    return [issue(file, 1, 'database-or-backup')]
  }
  if (lower.endsWith('.xlsx') && !samplePaths.has(file)) return [issue(file, 1, 'unexpected-workbook')]
  if (/(?:^|\/)(?:node_modules|dist|target|\.workbuddy|\.venv)(?:\/|$)/i.test(file)) {
    return [issue(file, 1, 'local-artifact')]
  }
  return []
}

/** Return locations and categories only; matched values never leave this function. */
export function scanContent(content, file) {
  const issues = []
  const patterns = [
    ['private-key', /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/],
    ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
    ['npm-token', /\bnpm_[A-Za-z0-9]{20,}\b/],
    ['api-token', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/],
    ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/],
    ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ]
  const profilePlaceholders = new Set(['public', 'default', 'username', 'user', 'your-user', '用户名', '你的用户名'])
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    for (const [category, pattern] of patterns) if (pattern.test(line)) issues.push(issue(file, index + 1, category))
    for (const match of line.matchAll(/\b(?:https?|mysql|postgres(?:ql)?|mongodb(?:\+srv)?|redis|amqps?):\/\/([^\s/:@]+):([^\s/@]+)@/gi)) {
      if (!/^(?:<[^>]+>|\$\{[^}]+\}|%[^%]+%|REDACTED|your-password)$/i.test(match[2])) {
        issues.push(issue(file, index + 1, 'password-url'))
      }
    }
    for (const match of line.matchAll(/\b[A-Z]:[\\/]+Users[\\/]+([^\\/\r\n"'<>]+)(?=[\\/\r\n"'<>]|$)/gi)) {
      const user = match[1].trim().toLowerCase()
      if (!profilePlaceholders.has(user) && !/^%[^%]+%$/.test(user)) issues.push(issue(file, index + 1, 'user-profile-path'))
    }
    for (const match of line.matchAll(/(?<![A-Za-z0-9])1[3-9]\d{9}(?![A-Za-z0-9])/g)) {
      if (!testPhones.has(match[0])) issues.push(issue(file, index + 1, 'phone-number'))
    }
  }
  return issues
}

export function scanFixture(content, file = fixturePath) {
  try {
    const data = JSON.parse(content)
    if (!Array.isArray(data.assistants)) return [issue(file, 1, 'fixture-identity')]
    return data.assistants.flatMap(assistant => {
      // Fixture IDs preserve algorithm scenarios; only public identity fields use the sample allowlist.
      const letter = [...sampleStudents.keys()].find(key => assistant.name === `示例学生${key}`)
      const allowedNo = assistant.studentNo === undefined ||
        [String(['A', 'B', 'C'].indexOf(letter) + 1), `SAMPLE-${letter}`, sampleStudents.get(letter)].includes(assistant.studentNo)
      return letter && assistant.name === `示例学生${letter}` && allowedNo ? [] : [issue(file, 1, 'fixture-identity')]
    })
  } catch {
    return [issue(file, 1, 'fixture-format')]
  }
}

function allowedAuthor(value) {
  const author = String(value ?? '').trim()
  return !author || /^示例/.test(author) || /^(?:Microsoft (?:Excel|Office(?: User)?)|WPS(?: Office)?|LibreOffice|SheetJS|xlsx-js-style|openpyxl)$/i.test(author)
}

/** Workbooks are parsed in memory; no files or personal values are emitted. */
export function scanWorkbook(buffer, file) {
  try {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const issues = []
    for (const props of [workbook.Props, workbook.Custprops]) {
      for (const [key, value] of Object.entries(props ?? {})) {
        if (/(?:author|creator|lastmodifiedby)/i.test(key) && !allowedAuthor(value)) issues.push(issue(file, 1, 'workbook-author'))
      }
    }
    for (const sheet of Object.values(workbook.Sheets)) {
      for (const [address, cell] of Object.entries(sheet)) {
        if (address.startsWith('!') || cell.v === undefined || cell.v === null) continue
        const text = String(cell.v)
        const line = XLSX.utils.decode_cell(address).r + 1
        if (file === 'samples/示例学生C.xlsx' && address === 'D4' && text !== '学生：示例学生C（2026000003）') {
          issues.push(issue(file, line, 'workbook-extra-identity'))
        }
        // A cell may be a numeric phone, a string or a name-and-phone display cell.
        for (const match of text.matchAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g)) {
          if (!testPhones.has(match[0])) issues.push(issue(file, line, 'workbook-phone'))
        }
        for (const match of text.matchAll(/学生\s*[：:]\s*([^（）()]+?)\s*[（(]([^）)]+)[）)]/g)) {
          const letter = [...sampleStudents.keys()].find(key => match[1].trim() === `示例学生${key}`)
          if (!letter || match[2].trim() !== sampleStudents.get(letter)) issues.push(issue(file, line, 'workbook-student'))
        }
        issues.push(...scanContent(text, file).filter(item => item.category !== 'phone-number').map(item => ({ ...item, line })))
      }
    }
    return issues
  } catch {
    return [issue(file, 1, 'workbook-format')]
  }
}

async function git(cwd, args) {
  const { stdout } = await runFile('git', args, { cwd, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
  return stdout
}

/** --staged inspects every index blob, including files not changed in the current staging operation. */
export async function scanRepository({ cwd = process.cwd(), staged = false } = {}) {
  const entries = []
  if (staged) {
    const listing = (await git(cwd, ['ls-files', '--stage', '-z'])).toString('utf8')
    for (const item of listing.split('\0').filter(Boolean)) {
      const match = item.match(/^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/)
      if (match) entries.push({ file: match[4], hash: match[2], mode: match[1], stage: match[3] })
    }
  } else {
    const listing = (await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).toString('utf8')
    entries.push(...[...new Set(listing.split('\0').filter(Boolean))].map(file => ({ file })))
  }
  const issues = []
  let files = 0
  for (const entry of entries) {
    const file = normalizePath(entry.file)
    if (entry.stage && entry.stage !== '0') {
      issues.push(issue(file, 1, 'unmerged-index'))
      continue
    }
    let buffer
    if (staged) {
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        issues.push(issue(file, 1, 'non-regular-index-entry'))
        continue
      }
      buffer = await git(cwd, ['cat-file', 'blob', entry.hash])
    } else {
      const fullPath = path.resolve(cwd, file)
      if (!fullPath.startsWith(path.resolve(cwd) + path.sep)) {
        issues.push(issue(file, 1, 'unsafe-path'))
        continue
      }
      try {
        const stat = await lstat(fullPath)
        if (!stat.isFile()) {
          issues.push(issue(file, 1, 'non-regular-file'))
          continue
        }
        buffer = await readFile(fullPath)
      } catch (error) {
        if (error.code === 'ENOENT') continue // tracked deletion is not a publication candidate
        issues.push(issue(file, 1, 'unreadable-file'))
        continue
      }
    }
    files++
    const pathIssues = checkPath(file)
    issues.push(...pathIssues)
    if (pathIssues.length) continue
    if (file.toLowerCase().endsWith('.xlsx')) issues.push(...scanWorkbook(buffer, file))
    else if (!buffer.includes(0)) {
      const content = buffer.toString('utf8')
      issues.push(...scanContent(content, file))
      if (file === fixturePath) issues.push(...scanFixture(content, file))
    }
  }
  const unique = [...new Map(issues.map(item => [`${item.file}|${item.line}|${item.category}`, item])).values()]
  return { files, issues: unique }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some(arg => arg !== '--staged')) throw new Error('arguments')
    const result = await scanRepository({ staged: process.argv.includes('--staged') })
    for (const finding of result.issues) console.error(`${finding.file}:${finding.line} [${finding.category}]`)
    console.log(`Repository check: ${result.issues.length ? 'FAIL' : 'PASS'}; files=${result.files}; findings=${result.issues.length}`)
    process.exitCode = result.issues.length ? 1 : 0
  } catch {
    console.error('Repository check could not run. Use this script inside a Git repository, optionally with --staged.')
    process.exitCode = 2
  }
}

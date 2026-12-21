import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

function realpath(p) {
  return (realpathSync.native ?? realpathSync)(p)
}

function formatAlternateObjects(objectsDir) {
  const normalized = process.platform === 'win32' ? objectsDir.replaceAll('\\', '/') : objectsDir
  return JSON.stringify(normalized)
}

// Never borrow a caller's Git index, overlay or repository.
function git(cwd, args, input, index, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  return execFileSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'core.hooksPath=',
    '-c', 'core.longpaths=true',
    '-c', 'commit.gpgSign=false',
    ...args
  ], {
    cwd, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...env,
      ...extraEnv,
      ...(index ? { GIT_INDEX_FILE: index } : {}),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Eval',
      GIT_COMMITTER_NAME: 'Eval',
      GIT_AUTHOR_EMAIL: 'eval@localhost',
      GIT_COMMITTER_EMAIL: 'eval@localhost'
    }
  })
}

function toPosix(p) {
  return String(p).replaceAll('\\', '/').replace(/^\.\//, '')
}

function globToRegExp(pattern) {
  const pat = toPosix(pattern)
  let re = '^'
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]
    if (c === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      re += '\\' + c
    } else {
      re += c
    }
  }
  re += '$'
  return new RegExp(re)
}

export function matchGlob(filePath, pattern) {
  return globToRegExp(pattern).test(toPosix(filePath))
}

function collectWorktreePaths(root) {
  const tracked = git(root, ['ls-files', '--stage', '-z'])
  if (tracked.split('\0').some(row => /^(?:160000|120000) |^\d+ [a-f0-9]+ [1-3]\t/.test(row)))
    throw new Error('Submodules, symlinks and unresolved merges are unsupported')
  const trackedFiles = tracked.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1))
  const untrackedFiles = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  for (const file of untrackedFiles) {
    if (lstatSync(join(root, file)).isSymbolicLink())
      throw new Error('Submodules, symlinks and unresolved merges are unsupported')
  }
  return { trackedFiles, untrackedFiles }
}

function writeWorktreeTree(root) {
  const { trackedFiles, untrackedFiles } = collectWorktreePaths(root)
  const allFiles = [...trackedFiles, ...untrackedFiles]
  const files = allFiles.length ? allFiles.join('\0') + '\0' : ''
  const gitDir = resolve(root, git(root, ['rev-parse', '--git-dir']).trimEnd())
  const index = join(gitDir, `eval-diff-${randomUUID()}.index`)
  try {
    git(root, ['read-tree', '--empty'], undefined, index)
    if (files) git(root, ['update-index', '--add', '--remove', '-z', '--stdin'], files, index)
    return git(root, ['write-tree'], undefined, index).trim()
  } finally {
    rmSync(index, { force: true })
  }
}

function truncatePatch(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { patch: text, patchTruncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { patch: buf.subarray(0, end).toString('utf8'), patchTruncated: true }
}

export function resolveWorkspaceDiff(result, { maxPatchBytes = 32768 } = {}) {
  const pre = result?.workspaceDiff
  if (
    pre && typeof pre === 'object' &&
    Array.isArray(pre.changedFiles) &&
    Array.isArray(pre.addedFiles) &&
    Array.isArray(pre.deletedFiles)
  ) {
    const changedFiles = pre.changedFiles.map(toPosix).sort()
    const addedFiles = pre.addedFiles.map(toPosix).sort()
    const deletedFiles = pre.deletedFiles.map(toPosix).sort()
    const stat = typeof pre.stat === 'string' ? pre.stat : ''
    const truncated = typeof pre.patch === 'string'
      ? truncatePatch(pre.patch, maxPatchBytes)
      : { patch: '', patchTruncated: false }
    return {
      source: 'result',
      hasChanges: Boolean(changedFiles.length || addedFiles.length || deletedFiles.length),
      changedFiles,
      addedFiles,
      deletedFiles,
      stat,
      patch: truncated.patch,
      patchTruncated: Boolean(pre.patchTruncated || truncated.patchTruncated)
    }
  }

  if (typeof result?.cwd !== 'string' || !result.cwd || !existsSync(result.cwd)) {
    return null
  }

  const root = realpath(result.cwd)
  const tree = writeWorktreeTree(root)
  const baseRef = result.snapshot?.tree || result.snapshot?.commit || 'HEAD'
  const extraEnv = {}
  if (typeof result.store === 'string' && result.store && existsSync(result.store)) {
    const storeObjects = join(realpath(result.store), 'snapshots.git', 'objects')
    if (existsSync(storeObjects)) {
      extraEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = formatAlternateObjects(storeObjects)
    }
  }
  const diffFlags = ['--no-ext-diff', '--no-color', '--no-renames']
  const statusRaw = git(root, ['diff', ...diffFlags, '--name-status', '-z', baseRef, tree], undefined, undefined, extraEnv)
  const tokens = statusRaw.split('\0').filter(Boolean)
  const changedFiles = []
  const addedFiles = []
  const deletedFiles = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i][0]
    const file = toPosix(tokens[i + 1])
    if (code === 'A') addedFiles.push(file)
    else if (code === 'D') deletedFiles.push(file)
    else changedFiles.push(file)
  }
  changedFiles.sort()
  addedFiles.sort()
  deletedFiles.sort()
  const stat = git(root, ['diff', ...diffFlags, '--stat', baseRef, tree], undefined, undefined, extraEnv).trimEnd()
  const rawPatch = git(root, ['diff', ...diffFlags, baseRef, tree], undefined, undefined, extraEnv)
  return {
    source: 'git',
    hasChanges: Boolean(changedFiles.length || addedFiles.length || deletedFiles.length),
    changedFiles,
    addedFiles,
    deletedFiles,
    stat,
    ...truncatePatch(rawPatch, maxPatchBytes)
  }
}

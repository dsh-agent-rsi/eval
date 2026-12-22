#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export function validateTagVersion(tag, pkgVersion) {
  if (typeof tag !== 'string') throw new Error('Expected --tag vX.Y.Z')
  const match = TAG_RE.exec(tag.trim())
  if (!match) throw new Error(`Invalid release tag "${tag}". Expected vX.Y.Z or vX.Y.Z-prerelease.`)
  const version = match[1]
  if (version !== pkgVersion) {
    throw new Error(`Tag "${tag}" does not match package.json version "${pkgVersion}".`)
  }
  return { tag: tag.trim(), version, prerelease: version.includes('-') }
}

export function extractSection(changelogText, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headingRe = new RegExp(`^## \\[${escaped}\\](?:\\s+-\\s+[^\\r\\n]+)?\\s*$`, 'm')
  const match = headingRe.exec(changelogText)
  if (!match) throw new Error(`CHANGELOG.md is missing section "## [${version}]".`)
  const afterHeading = changelogText.slice(match.index + match[0].length)
  const nextHeading = /^## \[/m.exec(afterHeading)
  const rawBody = (nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading)
    .replace(/^\[[^\]]+\]:\s+\S+.*$/gm, '')
    .trim()
  if (!rawBody) throw new Error(`CHANGELOG.md section "## [${version}]" is empty.`)
  return rawBody
}

export function inferRepoSlug(pkg) {
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || ''
  const match = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i)
  return match ? match[1] : null
}

export function findPreviousTag(currentTag, cwd = process.cwd()) {
  try {
    const out = execFileSync('git', ['tag', '--list', 'v*', '--sort=-v:refname'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    })
    const tags = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    const idx = tags.indexOf(currentTag)
    return idx >= 0 ? (tags[idx + 1] || null) : (tags[0] || null)
  } catch {
    return null
  }
}

export function buildReleaseNotes({ tag, pkg, changelogText, repo, prevTag = null }) {
  const meta = validateTagVersion(tag, pkg.version)
  const body = extractSection(changelogText, meta.version)
  const slug = repo || inferRepoSlug(pkg)
  const footer = slug
    ? (prevTag
      ? `\n\n**Full Changelog**: https://github.com/${slug}/compare/${prevTag}...${meta.tag}`
      : `\n\n**Full Changelog**: https://github.com/${slug}/commits/${meta.tag}`)
    : ''
  return { ...meta, prevTag, notes: body + footer + '\n' }
}

function parseCli(argv) {
  const opts = { changelog: 'CHANGELOG.md', package: 'package.json', check: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') { opts.check = true; continue }
    if (!arg.startsWith('--') || i + 1 >= argv.length) throw new Error('Invalid option: ' + arg)
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    opts[key] = argv[++i]
  }
  if (!opts.tag) throw new Error('Missing required option --tag')
  return opts
}

const isMain = Boolean(process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))

if (isMain) {
  try {
    const opts = parseCli(process.argv.slice(2))
    const pkg = JSON.parse(readFileSync(resolve(opts.package), 'utf8'))
    const changelogText = readFileSync(resolve(opts.changelog), 'utf8')
    const prevTag = opts.prevTag !== undefined ? (opts.prevTag || null) : findPreviousTag(opts.tag)
    const result = buildReleaseNotes({
      tag: opts.tag,
      pkg,
      changelogText,
      repo: opts.repo,
      prevTag
    })
    if (opts.out) writeFileSync(resolve(opts.out), result.notes, 'utf8')
    if (opts.check) {
      console.log(JSON.stringify({
        tag: result.tag,
        version: result.version,
        prerelease: result.prerelease,
        prevTag: result.prevTag
      }))
    } else if (!opts.out) {
      process.stdout.write(result.notes)
    }
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}

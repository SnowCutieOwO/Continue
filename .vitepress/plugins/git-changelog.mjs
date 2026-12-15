import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const execFileAsync = promisify(execFile)

const VIRTUAL_MODULE_ID = 'virtual:nolebase-git-changelog'
const RESOLVED_VIRTUAL_MODULE_ID = `\0${VIRTUAL_MODULE_ID}`
const RECORD_START = '\x1e'
const HEADER_END = '\x1f'
const LOG_FORMAT = `%x1e%H%x00%an%x00%ae%x00%aI%x00%s%x00%D%x00%b%x1f`

function runGit(args, cwd, maxBuffer = 64 * 1024 * 1024) {
  return execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer,
    windowsHide: true,
  })
}

function pathspecsFor(include) {
  const patterns = Array.isArray(include) ? include : [include]
  return patterns.map(pattern =>
    pattern.startsWith('!')
      ? `:(exclude)${pattern.slice(1)}`
      : `:(glob)${pattern}`,
  )
}

async function listCurrentFiles(cwd, include) {
  const { stdout } = await runGit(
    ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecsFor(include)],
    cwd,
  )
  return stdout.split('\0').filter(Boolean)
}

function toPagePath(gitPath, srcDir, cwd) {
  const relativePath = relative(srcDir, resolve(cwd, gitPath)).split(sep).join('/')
  if (relativePath.startsWith('../'))
    return gitPath.split('\\').join('/')
  return relativePath.replace(/^\.\//, '')
}

function parseNameStatus(statusText) {
  const changes = []
  const tokens = statusText.split('\0')

  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++]
    if (!status)
      continue

    if (status[0] === 'R' || status[0] === 'C') {
      const oldPath = tokens[index++]
      const newPath = tokens[index++]
      if (oldPath && newPath)
        changes.push({ type: status[0], oldPath, newPath })
    }
    else {
      const path = tokens[index++]
      if (path)
        changes.push({ type: status[0], path })
    }
  }

  return changes
}

function parseCommitChunk(chunk) {
  const headerEnd = chunk.indexOf(HEADER_END)
  if (headerEnd === -1)
    return null

  const header = chunk.slice(0, headerEnd)
  const fields = header.split('\0')
  if (fields.length < 6)
    return null

  const statusText = chunk.slice(headerEnd + 1).replace(/^\0?\r?\n/, '')
  return {
    hash: fields[0],
    authorName: fields[1],
    authorEmail: fields[2],
    date: fields[3],
    message: fields[4],
    refs: fields[5],
    body: fields.slice(6).join('\0'),
    changes: parseNameStatus(statusText),
  }
}

async function generateChangelog(options, srcDir, log) {
  const {
    cwd,
    include,
    maxGitLogCount,
    repoURL,
    getCommitURL,
    getReleaseTagURL,
    getReleaseTagsURL,
    mapAuthors,
  } = options

  const currentFiles = await listCurrentFiles(cwd, include)
  if (!currentFiles.length)
    return { commits: [], authors: [] }

  const logStartedAt = Date.now()
  const { stdout } = await runGit(
    ['-c', 'core.quotepath=false', 'log', '-z', `--format=${LOG_FORMAT}`, '--name-status', '-M', '--no-color'],
    cwd,
    256 * 1024 * 1024,
  )
  log(`git log finished in ${Date.now() - logStartedAt}ms`)

  const maxCount = maxGitLogCount == null || maxGitLogCount < 0 ? Infinity : maxGitLogCount
  const pathToPage = new Map(currentFiles.map(path => [path, toPagePath(path, srcDir, cwd)]))
  const counts = new Map()
  const allAuthors = new Map()
  const commits = []
  const chunks = stdout.split(RECORD_START)

  // 最新的提交先出现，所以反向遍历时可以把“旧路径”映射到当前文件。
  for (let chunkIndex = 1; chunkIndex < chunks.length; chunkIndex++) {
    const raw = parseCommitChunk(chunks[chunkIndex])
    if (!raw)
      continue

    const pagePaths = new Set()
    const removals = []
    const additions = []

    for (const change of raw.changes) {
      if (change.type === 'R' || change.type === 'C') {
        const pagePath = pathToPage.get(change.newPath)
        if (pagePath)
          pagePaths.add(pagePath)

        // 反向看历史时，改名前的路径属于同一个当前文件；新增/复制出的新路径在更早的历史中不存在。
        removals.push(change.newPath)
        if (change.type === 'R' && pagePath)
          additions.push([change.oldPath, pagePath])
      }
      else if (change.type === 'A') {
        const pagePath = pathToPage.get(change.path)
        if (pagePath)
          pagePaths.add(pagePath)
        removals.push(change.path)
      }
      else if (change.type === 'D') {
        removals.push(change.path)
      }
      else {
        const pagePath = pathToPage.get(change.path)
        if (pagePath)
          pagePaths.add(pagePath)
      }
    }

    const selectedPaths = []
    for (const pagePath of pagePaths) {
      const count = counts.get(pagePath) ?? 0
      if (count >= maxCount)
        continue
      counts.set(pagePath, count + 1)
      selectedPaths.push(pagePath)
    }

    for (const path of removals)
      pathToPage.delete(path)
    for (const [path, pagePath] of additions)
      pathToPage.set(path, pagePath)

    if (!selectedPaths.length)
      continue

    commits.push(await resolveCommit(raw, selectedPaths, options, allAuthors))
  }

  return { commits, authors: [...allAuthors.values()] }
}

async function callOrRead(value, commit) {
  return typeof value === 'function' ? await value(commit) : value
}

function defaultCommitURL(commit) {
  return `${commit.repo_url}/commit/${commit.hash}`
}

function defaultReleaseTagURL(commit) {
  return `${commit.repo_url}/releases/tag/${commit.tag}`
}

function defaultReleaseTagsURL(commit) {
  return commit.tags?.map(tag => `${commit.repo_url}/releases/tag/${tag}`)
}

function parseTags(refs) {
  if (!refs)
    return []
  return refs
    .split(', ')
    .map(ref => ref.trim())
    .filter(ref => ref.startsWith('tag: '))
    .map(ref => ref.replace('tag: ', '').trim())
}

async function resolveCommit(raw, paths, options, allAuthors) {
  const { repoURL, getCommitURL, getReleaseTagURL, getReleaseTagsURL, mapAuthors } = options
  const commit = {
    paths,
    hash: raw.hash,
    date_timestamp: new Date(raw.date).getTime(),
    message: raw.message,
    authors: [],
  }

  commit.repo_url = await callOrRead(repoURL, commit) ?? 'https://github.com/example/example'
  commit.hash_url = await callOrRead(getCommitURL, commit) ?? defaultCommitURL(commit)

  const tags = parseTags(raw.refs)
  if (tags.length > 0) {
    commit.tags = tags
    commit.tag = tags[0]
    commit.release_tag_url = await callOrRead(getReleaseTagURL, commit) ?? defaultReleaseTagURL(commit)
    commit.release_tags_url = await callOrRead(getReleaseTagsURL, commit) ?? defaultReleaseTagsURL(commit)
  }

  const authors = resolveAuthors(raw, mapAuthors)
  for (const author of authors)
    allAuthors.set(author.name, author)
  commit.authors = authors.map(author => author.name)
  return commit
}

const multipleAuthorsRegex = /^ *Co-authored-by: ?([^<]*)<([^>]*)> */gim

function getCoAuthors(body) {
  if (!body)
    return []
  return [...body.matchAll(multipleAuthorsRegex)].map((result) => {
    const [, name, email] = result
    return { name: name.trim(), email: email.trim() }
  })
}

function findMapAuthorByName(mapContributors, authorName) {
  return mapContributors?.find(item =>
    item.mapByNameAliases?.includes(authorName)
    || item.name === authorName
    || item.username === authorName
    || item.nameAliases?.includes(authorName),
  )
}

function findMapAuthorByEmail(mapContributors, authorEmail) {
  return mapContributors?.find(item =>
    item.mapByEmailAliases?.includes(authorEmail)
    || item.emailAliases?.includes(authorEmail),
  )
}

function findMapAuthorByGitHub(mapContributors, authorName, authorEmail) {
  const github = getGitHubUserNameFromNoreplyAddress(authorEmail)
  if (!github?.userName)
    return undefined

  const mappedByName = findMapAuthorByName(mapContributors, github.userName)
  if (mappedByName?.username)
    return mappedByName
  return { name: authorName, username: github.userName }
}

function findMapAuthorLink(creator) {
  if (!creator.links && creator.username)
    return `https://github.com/${creator.username}`
  if (typeof creator.links === 'string' && creator.links)
    return creator.links
  if (!Array.isArray(creator.links))
    return undefined
  for (const type of ['github', 'twitter']) {
    const matchedEntry = creator.links.find(link => link.type === type)
    if (matchedEntry)
      return matchedEntry.link
  }
  return creator.links[0]?.link
}

function getGitHubUserNameFromNoreplyAddress(email = '') {
  const match = email.match(/^(?:(?<userId>\d+)\+)?(?<userName>[a-zA-Z\d-]{1,39})@users.noreply.github.com$/)
  return match?.groups
}

function newAvatarForAuthor(mappedAuthor, email = '') {
  if (mappedAuthor) {
    if (mappedAuthor.avatar)
      return mappedAuthor.avatar
    if (mappedAuthor.username)
      return `https://github.com/${mappedAuthor.username}.png`
  }
  const hash = createHash('sha256').update(email).digest('hex')
  return `https://gravatar.com/avatar/${hash}?d=retro`
}

function resolveAuthors(raw, mapContributors) {
  const candidates = [
    { name: raw.authorName, email: raw.authorEmail },
    ...getCoAuthors(raw.body),
  ].filter(author => !(author.name.match(/\[bot\]/i) || author.email?.match(/\[bot\]/i)))

  return candidates.map((author) => {
    const mapped = findMapAuthorByName(mapContributors, author.name)
      ?? (author.email ? findMapAuthorByEmail(mapContributors, author.email) : undefined)
      ?? findMapAuthorByGitHub(mapContributors, author.name, author.email)

    if (!mapped) {
      return {
        name: author.name,
        avatarUrl: newAvatarForAuthor(undefined, author.email),
      }
    }

    const url = findMapAuthorLink(mapped)
    return {
      name: mapped.name ?? author.name,
      ...(mapped.i18n ? { i18n: mapped.i18n } : {}),
      ...(url ? { url } : {}),
      avatarUrl: newAvatarForAuthor(mapped, author.email),
    }
  })
}

export function GitChangelog(options = {}) {
  const {
    cwd = process.cwd(),
    include = ['**/*.md', '!node_modules'],
    maxGitLogCount,
    repoURL = 'https://github.com/example/example',
    getCommitURL = defaultCommitURL,
    getReleaseTagURL = defaultReleaseTagURL,
    getReleaseTagsURL = defaultReleaseTagsURL,
    mapAuthors = [],
  } = options ?? {}

  const rootDir = resolve(cwd)
  let srcDir = rootDir
  let data
  let dataPromise

  const log = message => console.info(`[git-changelog] ${message}`)

  function resolveSrcDir(config) {
    const configuredSrcDir = config.vitepress?.srcDir
    if (!configuredSrcDir) {
      srcDir = rootDir
      return
    }
    const configRoot = config.root ? resolve(config.root) : rootDir
    srcDir = isAbsolute(configuredSrcDir) ? configuredSrcDir : resolve(configRoot, configuredSrcDir)
  }

  function ensureData() {
    if (dataPromise)
      return dataPromise

    const startedAt = Date.now()
    dataPromise = generateChangelog({
      cwd: rootDir,
      include,
      maxGitLogCount,
      repoURL,
      getCommitURL,
      getReleaseTagURL,
      getReleaseTagsURL,
      mapAuthors,
    }, srcDir, log).then((result) => {
      data = result
      log(`generated ${result.commits.length} commits / ${result.authors.length} authors in ${Date.now() - startedAt}ms`)
      return result
    }).catch((error) => {
      dataPromise = undefined
      throw error
    })
    return dataPromise
  }

  return {
    name: 'vitepress-plugin-git-changelog-one-shot',
    config() {
      return {
        optimizeDeps: {
          exclude: ['@nolebase/vitepress-plugin-git-changelog/client'],
        },
        ssr: {
          noExternal: [
            '@nolebase/vitepress-plugin-git-changelog',
            '@nolebase/ui',
          ],
        },
      }
    },
    configResolved(config) {
      resolveSrcDir(config)
    },
    async buildStart() {
      await ensureData()
    },
    resolveId(source) {
      if (source === VIRTUAL_MODULE_ID || source.startsWith(`${VIRTUAL_MODULE_ID}?`))
        return RESOLVED_VIRTUAL_MODULE_ID
    },
    async load(id) {
      if (!id.startsWith(RESOLVED_VIRTUAL_MODULE_ID))
        return null
      const changelog = await ensureData()
      return `export default ${JSON.stringify(changelog)}`
    },
  }
}

export default GitChangelog

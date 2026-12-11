import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

function inside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

// npm writes the requested dependency name even for scoped packages and local
// tarballs. Resolve that package's own bin, independent of PATH/shim precedence.
async function installedEntry(prefix, executable) {
  const manifest = JSON.parse(await readFile(path.join(prefix, 'package.json'), 'utf8'))
  const names = Object.keys(manifest.dependencies || {})
  const invalid = () => Object.assign(new Error(`Installed package does not declare a usable bin for ${executable}`), { code: 'EINVALIDBIN' })
  if (names.length !== 1 || !/^(?:@[\w.~-]+\/)?[\w~-][\w.~-]*$/.test(names[0])) throw invalid()
  const modules = await realpath(path.join(prefix, 'node_modules'))
  const pkg = await realpath(path.join(modules, names[0]))
  if (!inside(modules, pkg)) throw invalid()
  const metadata = JSON.parse(await readFile(path.join(pkg, 'package.json'), 'utf8'))
  const bin = typeof metadata.bin === 'string'
    ? (metadata.name?.split('/').at(-1) === executable && metadata.bin)
    : metadata.bin?.[executable]
  if (typeof bin !== 'string' || !inside(pkg, path.resolve(pkg, bin))) throw invalid()
  const entry = await realpath(path.resolve(pkg, bin))
  if (!inside(pkg, entry) || !(await stat(entry)).isFile()) throw invalid()
  return entry
}

export async function prepareWindowsPackageExecutable({ packageSpec, executable, cacheDir, registry, env, runNpm }) {
  const root = path.join(path.resolve(cacheDir), '_winpkg')
  const hash = createHash('sha256').update(packageSpec)
  // Development builds can replace a local tarball without changing its path.
  const localPath = packageSpec.replace(/^file:/, '')
  if (path.isAbsolute(localPath) && (await stat(localPath)).isFile()) {
    hash.update('\0')
    for await (const chunk of createReadStream(localPath)) hash.update(chunk)
  }
  const key = hash.digest('hex').slice(0, 32)
  const prefix = path.join(root, key)
  await mkdir(root, { recursive: true })
  try {
    await stat(prefix)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const stage = await mkdtemp(path.join(root, 'install-'))
    try {
      await writeFile(path.join(stage, 'package.json'), '{"private":true}\n')
      await runNpm(['install', '--global=false', '--prefix', stage, '--registry', registry, '--cache', cacheDir,
        '--no-audit', '--no-fund', '--no-package-lock', '--install-links', '--save-prod', '--save-exact', '--', packageSpec])
      await installedEntry(stage, executable)
      // Another controller may have published its complete installation first.
      try { await rename(stage, prefix) } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) ||
            !(await stat(prefix).catch(() => undefined))?.isDirectory()) throw error
      }
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  let command
  try {
    command = await installedEntry(prefix, executable)
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EINVALIDBIN'].includes(error.code) && !(error instanceof SyntaxError)) throw error
    const message = `unable to resolve npm executable shim: ${executable}`
    throw Object.assign(new Error(message, { cause: error }), { code: 78, stderr: message })
  }
  const inherited = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1]
  const pathValue = [path.dirname(process.execPath), path.join(prefix, 'node_modules', '.bin'), inherited].filter(Boolean).join(path.delimiter)
  return { executable, kind: 'node', command, pathValue, environment: {} }
}

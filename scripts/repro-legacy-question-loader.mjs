/** Reproduce the pre-anchor DSH loader failure in an isolated web profile. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assertProfileComponents, installPackedBundle } from './packed-profile.mjs'
import { launchDsh, removeTemporaryRoot } from './mobile-boot-fixture.mjs'

const binary = resolve(process.env.DSH_BOOT_SMOKE_BIN ?? '')
const tarball = resolve(process.env.DSH_BOOT_SMOKE_MOBILE_TARBALL ?? '')
const host = createRequire(binary)('@deepseek-ai/dsh/package.json')
assert.equal(host.version, '0.1.1-rc.2', 'Use the isolated legacy runtime')
await access(tarball)
const prefix = 'dsh-mobile-legacy-loader-'
const root = await mkdtemp(join(tmpdir(), prefix))
const home = join(root, 'home')
const profile = join(home, 'profiles', 'web')

async function boot(expectMissing) {
  const server = launchDsh(root, home, binary)
  let startupError
  try {
    await server.ready()
  } catch (error) {
    startupError = error
  } finally {
    const exit = await server.close()
    assert(!exit.forced, 'Server required a forced shutdown')
    if (!expectMissing) {
      if (startupError) throw startupError
      assert(exit.code === 0 || exit.signal === 'SIGTERM')
    } else {
      assert(startupError && exit.code === 1, 'Expected a startup rejection')
      const logs = server.logs().replaceAll('\\', '/')
      assert(logs.includes('failed to import loader entry dsh-ui-fixes') &&
        logs.includes('ERR_MODULE_NOT_FOUND') &&
        logs.includes(join(profile, 'packages/question-fixes/lib/index.mjs').replaceAll('\\', '/')),
        'The host did not report the expected profile-relative resolution failure')
    }
  }
}

try {
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))
  await writeFile(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\npackageImportMethod: copy\n')
  await boot(false)
  await installPackedBundle(tarball, profile, { dshBin: binary })
  const installed = join(profile, 'node_modules', 'dsh-mobile')
  await assertProfileComponents(installed)
  await boot(true)
  await assertProfileComponents(installed)
} finally {
  await removeTemporaryRoot(root, prefix)
}
console.log('Reproduced DSH 0.1.1-rc.2 resolving the installed question-card entry from the web profile.')

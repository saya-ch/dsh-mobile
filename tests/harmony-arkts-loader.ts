import { rolldown } from 'rolldown'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

/** Transpile one SDK-independent ArkTS module, not a separately maintained JS copy. */
export async function importArkts(relative: string): Promise<unknown> {
  const source = fileURLToPath(new URL(relative, import.meta.url))
  const build = await rolldown({
    input: source,
    plugins: [{
      name: 'portable-arkts-loader',
      async load(id) {
        if (id.endsWith('.ets')) return { code: await readFile(id, 'utf8'), moduleType: 'ts' }
      },
      resolveId(specifier, importer) {
        if (specifier.startsWith('.') && importer !== undefined) {
          const path = resolve(dirname(importer), specifier)
          return path.endsWith('.ets') ? path : `${path}.ets`
        }
        return null
      },
    }],
  })
  const generated = await build.generate({ format: 'esm' })
  await build.close()
  const code = generated.output[0].code
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

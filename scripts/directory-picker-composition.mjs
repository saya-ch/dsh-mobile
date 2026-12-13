/**
 * Which directory-flow owner DSH resolved at boot.
 *
 * DSH composes `directory-picker` as `dsh-host-directory-picker-auto`, which
 * mounts the Host backend and the Client face together and picks `browse`
 * whenever the host is reachable from a remote authority or has no display.
 * Its client face then fills the same directory-flow slots a plugin-owned
 * picker would use, and carries the official styling and folder creation.
 *
 * When DSH resolved `native` instead, no web face is
 * available for a remote browser to open, so the plugin keeps its own
 * in-page flow as the fallback.
 *
 * Fixtures must follow the host's decision rather than assume one, because a
 * Linux CI runner is a browse host while a developer's Windows or macOS
 * machine is a native one.
 */

/** Check one selected interaction, not the number of available factories. */
export async function browsePickerOwnsFlow(page) {
  return page.evaluate(() => {
    const entries = globalThis.__DSH_BOOT__?.entries
    if (!Array.isArray(entries)) return false
    const browse = '@deepseek-ai/dsh-client-ui-directory-picker-browse'
    const native = '@deepseek-ai/dsh-client-ui-directory-picker-native'
    const adaptive = '@deepseek-ai/dsh-host-directory-picker-auto'
    const pickerIds = entries.map(entry => entry?.id).filter(id => [native, browse, adaptive].includes(id))
    if (pickerIds.includes(adaptive)) {
      const kind = globalThis.__DSH_DIRECTORY_PICKER_BACKEND__?.kind
      if (pickerIds.length !== 3 || !pickerIds.includes(native) || !pickerIds.includes(browse)
        || !['browse', 'native'].includes(kind)) throw new Error('Invalid adaptive picker composition')
      return kind === 'browse'
    }
    if (pickerIds.length > 1) throw new Error('Expected one legacy picker')
    return pickerIds[0] === browse
  })
}

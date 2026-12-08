/**
 * JSON parsing for the configuration files this plugin reads.
 *
 * These files are not only written by the plugin. The control panel lets a user paste a configuration,
 * and every state file is documented as something a user may edit by hand. On Windows, editors and
 * PowerShell 5's `Set-Content` prepend a UTF-8 BOM, and `JSON.parse` rejects it with
 * `SyntaxError: Unexpected token '\uFEFF'` — a message that names the character without naming the cause.
 *
 * Reported twice in #DSH-MOBILE-PLUGIN-E for the mobile-access control state and once in
 * #DSH-MOBILE-PLUGIN-F for the same store. A BOM is a realistic state for a hand-edited file, not
 * corruption, so it is stripped rather than rejected.
 */

/** Strips one leading UTF-8 BOM, which `JSON.parse` treats as an unexpected token. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Parses JSON text that may carry a BOM. Throws the same errors `JSON.parse` does, minus the BOM case. */
export function parseJsonText(text: string): unknown {
  return JSON.parse(stripBom(text)) as unknown
}

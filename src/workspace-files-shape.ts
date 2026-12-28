/**
 * The Workspace Files wire shape, and how one caller speaks to either.
 *
 * DSH 0.4.0-alpha.2 changed all six `workspaceFiles` RPCs to take a
 * `WorkspaceLocation` (`{ path, hostId? }`) instead of a bare path string,
 * and made an absolute path mandatory. DSH 0.3 and earlier take the string.
 * Both hosts are inside the support window, so a caller has to speak the shape
 * its host understands without reading a version number.
 *
 * The shape is read, not guessed. The Client mounts every Remote contribution
 * into its own Typert registry, so the descriptor of a mounted endpoint names
 * the wire fields the endpoint expects: `path` on DSH 0.3, `location` on DSH
 * 0.4. That is a local read, so it costs no request and cannot mistake a
 * missing file for a host of the other shape.
 */

/** The absolute path of a file, and the execution host that owns it. */
export interface WorkspaceLocation {
  /** Non-local execution host identifier; absent for the local filesystem. */
  readonly hostId?: string
  /** The file's path on that host. */
  readonly path: string
}

/** The two wire shapes the six Workspace Files RPCs accept. */
export type WorkspaceFileShape = 'location' | 'path'

/** The wire field the DSH 0.4 Workspace Files RPCs take their target from. */
const LOCATION_WIRE = 'location'

/** The endpoint whose descriptor names the Workspace Files wire shape. */
export const WORKSPACE_FILES_STAT_ENDPOINT = 'workspaceFiles/stat'

/** The part of a mounted Remote descriptor this module reads. */
export interface WorkspaceFilesDescriptor {
  readonly parameters?: readonly { readonly wire?: string }[]
}

/**
 * The shape one host's mounted endpoint accepts.
 *
 * A descriptor that names the `location` field takes a `WorkspaceLocation`; one
 * that names `path` takes the bare path string. A descriptor that is absent or
 * names neither is a host this module does not recognize, and the caller has
 * to decide what to do rather than guess a shape.
 */
export function workspaceFileShapeOf(descriptor: WorkspaceFilesDescriptor | undefined): WorkspaceFileShape | undefined {
  if (descriptor === undefined) return undefined
  const wires = new Set((descriptor.parameters ?? []).map(parameter => parameter.wire))
  if (wires.has(LOCATION_WIRE)) return 'location'
  if (wires.has('path')) return 'path'
  return undefined
}

/**
 * The `workspaceFiles` args one shape expects, for the RPCs the plugin calls.
 *
 * Every Workspace Files RPC takes the Session scope and the target, and the
 * byte read additionally takes an options object. The scope and the options
 * are the same on both shapes; only the target field differs.
 *
 * The options are the caller's to add: `stat` declares no options parameter,
 * so a call that carried one would be refused by the Host for naming a field
 * the endpoint does not have.
 */
export function workspaceFileArgs(
  sessionId: string,
  path: string,
  hostId: string | undefined,
  shape: WorkspaceFileShape,
  options?: { readonly options: Record<string, unknown> },
): Record<string, unknown> {
  const scope = { workspaceFileScopeId: sessionId }
  const target = shape === 'location' ? workspaceLocation(path, hostId) : path
  const field = shape === 'location' ? LOCATION_WIRE : 'path'
  return options === undefined ? { ...scope, [field]: target } : { ...scope, [field]: target, options: options.options }
}

/** The `WorkspaceLocation` one file address names. */
export function workspaceLocation(path: string, hostId: string | undefined): WorkspaceLocation {
  return hostId === undefined ? { path } : { hostId, path }
}

/**
 * Whether one path is absolute in either spelling the Host accepts: POSIX
 * (`/a/b`), a Windows drive (`C:\a\b`), or a UNC share (`\\server\share`).
 */
export function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(path)
}

/**
 * Join a workspace-relative path to a session's working directory.
 *
 * A path that is already absolute is kept as it is. Without a known working
 * directory a relative path stays relative, and the caller has to decide what
 * to do about it rather than guess a root.
 */
export function resolveWorkspacePath(cwd: string | undefined, path: string): string {
  if (isAbsoluteWorkspacePath(path)) return path
  if (cwd === undefined || cwd === '') return path
  const separator = /^[A-Za-z]:[/\\]/u.test(cwd) && cwd.includes('\\') ? '\\' : '/'
  const base = cwd.replace(/[/\\]+$/u, '')
  const relative = path.replace(/^(?:\.?[/\\])+/u, '')
  return `${base}${separator}${relative}`
}

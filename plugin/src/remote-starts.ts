import { constants } from "node:fs"
import { access, lstat, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

export function remoteStartMarker(home = homedir()): string {
  return path.join(home, ".config", "spool", "allow-remote-starts")
}

/** Only the machine-local marker can grant consent, never a project plugin option. */
export async function remoteStartsEnabled(): Promise<boolean> {
  try { return (await lstat(remoteStartMarker())).isFile() }
  catch { return false }
}

/** The sender might be on a different OS; the destination checks its own paths again. */
export function validRemoteDirectory(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= 4096 && !value.includes("\0") &&
    /^(?:\/|~\/|[A-Za-z]:[/\\]|\\\\)/.test(value)
}

export async function resolveRemoteDirectory(directory: string | null): Promise<string | undefined> {
  const home = homedir()
  const candidate = directory === null ? home
    : directory.startsWith("~/") ? path.join(home, directory.slice(2)) : directory
  if (!path.isAbsolute(candidate)) return
  try {
    const canonical = await realpath(candidate)
    if (!(await stat(canonical)).isDirectory()) return
    await access(canonical, constants.X_OK)
    return canonical
  } catch { return }
}

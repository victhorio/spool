import { mkdir, appendFile } from "node:fs/promises"
import path from "node:path"
import { command } from "./command"

export async function startNativePostgres(root: string, bin: string, env: Record<string, string | undefined>) {
  const directory = path.join(root, "postgres")
  const socket = path.join(root, "pg")
  const postgresEnv = { ...env, LC_ALL: "C" }
  await mkdir(socket, { mode: 0o700 })
  await command([path.join(bin, "initdb"), "-D", directory, "-U", "spool", "--encoding=UTF8", "--auth=trust"], root, postgresEnv)
  // A private socket lets the fixture run without listening on any IP port.
  await appendFile(path.join(directory, "postgresql.conf"),
    `\nlisten_addresses = ''\nunix_socket_directories = '${socket.replaceAll("'", "''")}'\n`)
  const control = [path.join(bin, "pg_ctl"), "-D", directory, "--wait"]
  await command([...control, "-l", path.join(root, "postgres.log"), "start"], root, postgresEnv)
  const url = `postgresql:///postgres?user=spool&host=${encodeURIComponent(socket)}`
  return {
    url,
    sql: (query: string) => command([path.join(bin, "psql"), "-d", url, "-X", "-A", "-t",
      "-v", "ON_ERROR_STOP=1", "-c", query], root, postgresEnv),
    stop: async () => { await command([...control, "-m", "fast", "stop"], root, postgresEnv) },
  }
}

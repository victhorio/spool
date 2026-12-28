import { setTimeout as delay } from "node:timers/promises"

function launchctl(command: string, args: string[], timeout = 5_000): boolean {
  const result = Bun.spawnSync(["/bin/launchctl", command, ...args], {
    stdout: "ignore", stderr: "pipe", timeout, killSignal: "SIGKILL",
  })
  // launchctl print distinguishes a missing service (113) from a missing domain (112).
  if (command === "print" && result.exitCode === 113) return false
  if (!result.success) {
    const detail = result.stderr.toString().trim() ||
      (result.signalCode === "SIGKILL" ? "timed out or was killed" : `exited with ${result.signalCode ?? result.exitCode}`)
    throw new Error(`launchctl ${command} ${args[0]}: ${detail}`)
  }
  return true
}

export async function restartLaunchAgent(domain: string, label: string, plist: string, stopTimeout = 30_000) {
  const service = `${domain}/${label}`
  if (launchctl("print", [service])) {
    launchctl("bootout", [service])
    // bootout can return before launchd removes the old job.
    const deadline = performance.now() + stopTimeout
    while (true) {
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) throw new Error(`timed out waiting for ${label} to stop`)
      if (!launchctl("print", [service], Math.min(remaining, 5_000))) break
      await delay(Math.min(100, remaining))
    }
  }
  launchctl("bootstrap", [domain, plist])
}

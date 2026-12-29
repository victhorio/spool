// The packaged server selects one worker per process.
switch (process.argv[2]) {
  case "artifact-worker":
    await import("./artifact-worker")
    break
  case "timeline-worker":
    await import("./timeline-worker")
    break
  default:
    process.exitCode = 2
}

export {}

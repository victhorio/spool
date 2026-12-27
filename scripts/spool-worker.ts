// The packaged server selects one worker per process.
switch (process.argv[2]) {
  case "share-rewrite":
    await import("./share-rewrite")
    break
  case "timeline-worker":
    await import("./timeline-worker")
    break
  default:
    process.exitCode = 2
}

export {}

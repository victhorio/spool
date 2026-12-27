function category(name: string) {
  switch (name.toLowerCase()) {
    case "patch": case "apply_patch": case "edit": case "multiedit": case "write": case "write_file": return "edit"
    case "shell": case "bash": case "run_command": return "command"
    case "read": case "read_file": return "read"
    case "grep": case "glob": case "websearch": case "search": case "grep_search": case "find_by_name": return "search"
    case "skill": return "skill"
    default: return "other"
  }
}

function count(n: number, noun: string, plural = `${noun}s`) {
  return n ? `${n} ${n === 1 ? noun : plural}` : ""
}

export function ActivitySummary({ calls, size }: { calls: string[]; size: number }) {
  if (!calls.length) return <span>{size} steps</span>
  const counts = { edit: 0, command: 0, read: 0, search: 0, skill: 0, other: 0 }
  for (const name of calls) counts[category(name)]++
  const summary = [
    count(counts.edit, "edit"), count(counts.command, "command"), count(counts.read, "read"),
    count(counts.search, "search", "searches"), count(counts.skill, "skill"),
    count(counts.other, counts.other === calls.length ? "tool" : "other tool"),
  ].filter(Boolean).join(", ")
  return <span className="activity-summary">{summary}</span>
}

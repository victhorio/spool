export const railPadding = 12
export const continuationWidth = 47
const scrollGutters = 48
const minTab = 30
const maxTab = 420
export const compactLabelWidth = 43

export type TabLayout = {
  compact: boolean
  scroll: boolean
  arrows?: boolean
  widths?: number[]
  elastic?: { minimum: number[]; natural: number[]; room: number }
}

function sum(widths: number[]) {
  return widths.reduce((total, width) => total + width, 0)
}

/** Divide the spare width by weight, passing on any share a tab cannot use. */
function spread(minimum: number[], natural: number[], room: number, weights = natural.map(() => 1)) {
  let remaining = room - sum(minimum)
  let weight = sum(weights)
  const growth = natural.map((width, i) => (width - minimum[i]!) / weights[i]!)
  for (const i of natural.map((_, i) => i).toSorted((a, b) => growth[a]! - growth[b]!)) {
    if (growth[i]! * weight >= remaining) break
    remaining -= natural[i]! - minimum[i]!
    weight -= weights[i]!
  }
  const rate = weight > 0 ? Math.max(0, remaining / weight) : Infinity
  return natural.map((width, i) => Math.min(width, minimum[i]! + rate * weights[i]!))
}

export function tabLayout(labels: number[], viewport: number, more: boolean, mouse: boolean): TabLayout {
  const available = viewport - railPadding * 2 - (more ? continuationWidth : 0)
  const roomy = labels.map(width => Math.min(maxTab, Math.max(67, width + (mouse ? 36 : 22))))
  if (sum(roomy) <= available) return { compact: false, scroll: false }

  if (!mouse) {
    const visible = Math.max(44, viewport - railPadding * 2)
    return { compact: false, scroll: true, widths: roomy.map(width => Math.min(width, visible)) }
  }

  const fitted = labels.map(width => Math.min(maxTab, Math.max(minTab, width + 14)))
  if (sum(fitted) <= available) return { compact: true, scroll: false, widths: fitted }

  // A short title still fits when all the other folders borrow from its slot.
  const minimum = fitted.map(width => width <= compactLabelWidth ? width : minTab)
  const floor = sum(minimum)
  const visibleWithArrows = viewport - scrollGutters - railPadding * 2
  // Leave room for neighboring folders when the rail has only a small window.
  const reveal = Math.min(310, Math.max(minTab, visibleWithArrows * .6))
  const usefulRoom = floor + reveal - minTab
  const scroll = available < Math.min(sum(fitted), usefulRoom)
  const visible = viewport - (scroll ? scrollGutters : 0)
  const natural = fitted.map(width => Math.min(width, Math.max(44, visible - railPadding * 2)))
  const room = Math.min(sum(natural), scroll ? usefulRoom : available)
  if (sum(natural) <= room) return { compact: true, scroll, arrows: scroll, widths: natural }
  return { compact: true, scroll, arrows: scroll, widths: spread(minimum, natural, room), elastic: { minimum, natural, room } }
}

export function frontTabWidths(layout: TabLayout, front: number, from?: number[]) {
  const { widths, elastic } = layout
  if (!elastic || front < 0) return widths
  const { minimum, natural, room } = elastic
  const active = Math.min(natural[front]!, room - sum(minimum) + minimum[front]!)
  if (from && from[front]! >= active - .1) return from
  const neighborRoom = room - active
  const leftMin = minimum.slice(0, front)
  const rightMin = minimum.slice(front + 1)
  const leftMax = natural.slice(0, front)
  const rightMax = natural.slice(front + 1)
  const neighborMin = leftMin.concat(rightMin)
  const neighborMax = leftMax.concat(rightMax)
  if (!from) return spread(neighborMin, neighborMax, neighborRoom).toSpliced(front, 0, active)

  const weight = (distance: number) => .025 + 1 / distance ** 1.65
  const leftWeights = leftMin.map((_, i) => weight(front - i))
  const rightWeights = rightMin.map((_, i) => weight(i + 1))
  const ideal = sum(spread(neighborMin, neighborMax, neighborRoom, leftWeights.concat(rightWeights)).slice(0, front))
  // Both endpoints must cover the slot the pointer hit. Their interpolation will too.
  const start = sum(from.slice(0, front))
  const lower = Math.max(sum(leftMin), neighborRoom - sum(rightMax), start + from[front]! - active)
  const upper = Math.min(sum(leftMax), neighborRoom - sum(rightMin), start)
  const left = Math.min(upper, Math.max(lower, ideal))
  return [...spread(leftMin, leftMax, left, leftWeights), active,
    ...spread(rightMin, rightMax, neighborRoom - left, rightWeights)]
}

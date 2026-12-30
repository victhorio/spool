import mark from "./spool.svg"

export function SpoolMark() {
  return <img className="spool-mark" src={mark} alt="" />
}

const paths = {
  sort: "M7 4v16m-4-4 4 4 4-4M12 5h9m-9 5h6m-6 5h3",
  filter: "M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  folder: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  share: "M12 15V2L7 7M12 2 17 7M6 10H4V18Q4 21 7 21H17Q20 21 20 18V10H18",
  lock: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm6 5v2",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20Z",
  copy: "M6 15H5Q3 15 3 13V5Q3 3 5 3H13Q15 3 15 5V6M11 9H19Q21 9 21 11V19Q21 21 19 21H11Q9 21 9 19V11Q9 9 11 9Z",
  check: "m5 12 4 4L19 6",
  close: "m6 6 12 12M18 6 6 18",
  open: "M10 4H6Q3 4 3 7V18Q3 21 6 21H17Q20 21 20 18V14M21 3 10 14M14 3H21V10",
  panel: "M5 4H19Q22 4 22 7V17Q22 20 19 20H5Q2 20 2 17V7Q2 4 5 4ZM9 4V20M5.5 8V11",
  search: "M16.4 16.4 22 22M10.5 18A7.5 7.5 0 1 0 10.5 3A7.5 7.5 0 1 0 10.5 18Z",
  sessions: "M6 14 3 17V7Q3 3 7 3H14Q18 3 18 7M10 10H18Q22 10 22 14V22L18 19H10Q7 19 7 16V13Q7 10 10 10Z",
  artifacts: "M11 7H20Q22 7 22 9V20Q22 22 20 22H11Q9 22 9 20V9Q9 7 11 7ZM6 19 3 6Q2.6 4.3 4.6 3.8L13 2Q15 1.6 15.5 4",
  recent: "M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0Zm9-5v5l3.5 2",
  favorites: "M12 2 15 8.5 22 9.5 16.8 14.5 18.3 21.4 12 18 5.7 21.4 7.2 14.5 2 9.5 9 8.5Z",
  shared: "M10 13a5 5 0 0 0 7 .3l3-3a4.6 4.6 0 1 0-6.5-6.5L12 5.3M14 11a5 5 0 0 0-7-.3l-3 3a4.6 4.6 0 1 0 6.5 6.5l1.5-1.5",
  html: "M6 2H18Q20 2 20 4V20Q20 22 18 22H6Q4 22 4 20V4Q4 2 6 2ZM7.5 10 10.5 7 13 9 16.5 5.5M8 14H16M8 18H13",
  text: "M3 6H12M3 12H9M3 18H12M15.5 4H21.5M18.5 4V20M15.5 20H21.5",
  markdown: "M6 4 4 15M11 4 9 15M2 7H14M1.5 12H13.5M17 7H22M17 12H20M2 20H22",
  image: "M8 3H18Q21 3 21 6V18Q21 21 18 21H6Q3 21 3 18V9M3 17 9 11 15 17M13 15 16 12 21 17",
  info: "M12 22A10 10 0 1 1 12 2A10 10 0 1 1 12 22ZM10.5 11.5H12V17H13.5",
  download: "M12 3V15L7 10M12 15 17 10M3 16V18Q3 21 6 21H18Q21 21 21 18V16",
  chevron: "m6 9 6 6 6-6",
  paperclip: "m9 14.8 6.3-6.3a2 2 0 0 1 2.8 2.8l-7.1 7.1a3.8 3.8 0 0 1-5.4-5.4l8.1-8.1a5.4 5.4 0 0 1 7.6 7.6l-7.2 7.2",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  latest: "M12 3v13m-5-5 5 5 5-5M5 21h14",
}

export type IconName = keyof typeof paths

const weights: Partial<Record<IconName, number>> = {
  markdown: 1.8, text: 1.9, open: 1.9, download: 1.9, search: 1.95, more: 3.2,
}

export function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={weights[name] ?? 1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
      {name === "image" && <circle cx="5" cy="5" r="2.5" stroke="none" fill="currentColor" />}
      {name === "info" && <circle cx="12" cy="7.5" r="1.25" stroke="none" fill="currentColor" />}
    </svg>
  )
}

export function fileIcon(type: string) {
  switch (type) {
    case "text/html": return "html"
    case "text/markdown": return "markdown"
    case "text/plain": return "text"
    default: return "image"
  }
}

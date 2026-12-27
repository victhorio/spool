import { useEffect, useId, useRef, useState } from "react"
import { Icon } from "./icons"

export type ListChoice = {
  label: string
  options: [value: string, label: string][]
  value: string
  onChange: (value: string) => void
}

export function choiceLabel(choice?: ListChoice) {
  return choice?.options.find(([value]) => value === choice.value)?.[1]
}

/** Search within a sidebar control without changing the archive search. */
export function ListPicker({ choice, close }: { choice: ListChoice; close: (restoreFocus?: boolean) => void }) {
  const id = useId()
  const popup = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(() => Math.max(0, choice.options.findIndex(([value]) => value === choice.value)))
  const options = choice.options.filter(([, label]) => label.toLowerCase().includes(query.trim().toLowerCase()))
  const active = Math.min(index, options.length - 1)

  useEffect(() => {
    input.current?.focus()
  }, [])

  useEffect(() => {
    popup.current?.querySelector("[data-highlighted]")?.scrollIntoView({ block: "nearest" })
  }, [active, query])

  function select(value: string, keyboard = false) {
    choice.onChange(value)
    close(keyboard)
  }

  return (
    <div className="list-picker" ref={popup}>
      <input ref={input} role="combobox" aria-label={choice.label} placeholder={choice.label}
        aria-expanded="true" aria-controls={id} aria-autocomplete="list" autoComplete="off"
        aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
        value={query} onChange={event => { setQuery(event.target.value); setIndex(0) }}
        onBlur={() => close()}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          const key = event.key
          if (key === "Escape") close(true)
          else if (key === "Enter" && options[active]) select(options[active][0], true)
          else if (options.length && (key === "ArrowDown" || key === "ArrowUp"))
            setIndex((active + (key === "ArrowDown" ? 1 : -1) + options.length) % options.length)
          else return
          event.preventDefault()
          event.stopPropagation()
        }} />
      <div role="listbox" id={id} aria-label={choice.label}>
        {options.map(([value, label], i) => (
          <div key={value} id={`${id}-${i}`} role="option" aria-selected={value === choice.value}
            data-highlighted={i === active || undefined}
            onMouseDown={event => event.preventDefault()} onMouseMove={() => setIndex(i)} onClick={() => select(value)}>
            <span>{label}</span>
            {value === choice.value && <Icon name="check" size={16} />}
          </div>
        ))}
        {!options.length && <p role="status">No matches</p>}
      </div>
    </div>
  )
}

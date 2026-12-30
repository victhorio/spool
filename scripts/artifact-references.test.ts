import { expect, test } from "bun:test"
import { artifactRenderLimit, referenceNames, renderHtml, renderMarkdown, type ArtifactOutput } from "./artifact-references"

const content = (output: ArtifactOutput) => typeof output === "string" ? output : [...output].join("")

test("references and edits follow HTML tree construction while preserving the original markup", () => {
  const start = "<!-- 📎 -->\r\n<!DoCtYpE html>"
  const table = `<table><tr><td><a href='inner.csv'>inside</a></td></tr><a href=foster&amp;ed.csv>outside</a></table>`
  const picture = `<picture><table><source srcset="small.png 1x, ./large.png&#32;2x, bad.png invalid"></table></picture>`
  const kept = '<template><base href="/"><img src=template.png></template>' +
    '<script>const x = "<img src=script.png>"</script><noscript><img src=noscript.png></noscript>' +
    '<svg><image href="svg.png"/></svg>'
  const foreign = '<svg><foreignObject><image src="image%F0%9F%93%8E.png?x=1&amp;y=2"></foreignObject></svg>'
  const route = `<a href="/sessions/example">Reader link</a>`
  const source = start + table + picture + kept + foreign + route
  const names = ["foster&ed.csv", "inner.csv", "small.png", "large.png", "image📎.png"]
  expect(referenceNames(source, "text/html")).toEqual(names)

  const urls = new Map(names.map((name, index) => [name, `https://share.invalid/${index}`]))
  const ready = '<script>addEventListener("load", () => parent.postMessage({type:"spool-artifact-ready",path:location.pathname}, "https://reader.invalid"));</script>'
  expect(content(renderHtml(source, urls, "https://reader.invalid", true))).toBe(start + ready +
    '<table><tr><td><a href="https://share.invalid/1">inside</a></td></tr><a href="https://share.invalid/0">outside</a></table>' +
    '<picture><table><source srcset="https://share.invalid/2 1x, https://share.invalid/3 2x, bad.png invalid"></table></picture>' +
    kept + '<svg><foreignObject><image src="https://share.invalid/4?x=1&amp;y=2"></foreignObject></svg>' +
    '<a href="https://reader.invalid/sessions/example">Reader link</a>')

  const withBase = source + '<base href="/somewhere/">'
  expect(referenceNames(withBase, "text/html")).toEqual([])
  expect(content(renderHtml(withBase, urls, "https://reader.invalid", true))).toBe(start + ready + withBase.slice(start.length))
})

test("Markdown still binds decoded names and removes unsafe destinations", () => {
  const source = '[Entity][name] ![safe](file\\&copy;.txt) [unsafe](javascript&colon;alert%281%29)\n\n' +
    '[name]: file&copy;.txt\n\n<img src=ignored.png>'
  expect(referenceNames(source, "text/markdown")).toEqual(["file©.txt", "file&copy;.txt"])
  const rendered = content(renderMarkdown(source, new Map([["file©.txt", "https://share.invalid/file"]])))
  expect(rendered).toContain('href="https://share.invalid/file"')
  expect(rendered).toContain('src="file&amp;copy;.txt"')
  expect(rendered).toContain("<a >unsafe</a>")
  expect(rendered).toContain("&lt;img src=ignored.png&gt;")
})

test("reconstructed formatting elements rewrite an authored attribute once", () => {
  const source = "<p><a href='report.csv'>First</p>Second</a>"
  expect(referenceNames(source, "text/html")).toEqual(["report.csv"])
  const urls = new Map([["report.csv", "https://share.invalid/report"]])
  expect(content(renderHtml(source, urls, "", false))).toBe('<p><a href="https://share.invalid/report">First</p>Second</a>')
})

test("HTML rejects an oversized UTF-8 rewrite before yielding output", () => {
  const href = "https://share.invalid/" + "🌱".repeat(artifactRenderLimit / 4)
  const urls = new Map([["file.txt", href]])
  expect(() => renderHtml("<a href=file.txt>File</a>", urls, "", false)).toThrow("Artifact exceeds the render limit")
})

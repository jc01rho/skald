/**
 * Markdown heading-path extraction for embedding prefixes (pure functions only).
 *
 * For a document in markdown, every position (e.g. a chunk start offset) has an
 * effective heading path: the stack of ATX headings (`#`, `##`, ...) that are open
 * at that point, outermost first. Long documents embed each child chunk with the
 * path prepended so a chunk keeps its section context without an LLM call.
 *
 * Code fences (``` or ~~~) are tracked: a `#` line inside a fenced block is code,
 * not a heading, and never enters the stack.
 *
 * A heading only counts when it appears *before* the position it annotates. A chunk
 * that starts exactly at a heading line includes that heading in its own path, since
 * the text at that offset lives under it.
 */

export interface HeadingEntry {
    level: number
    text: string
    offset: number
}

const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/

/**
 * Scan a document once and return every ATX heading outside code fences, in order.
 *
 * @param document - full document text.
 */
export const extractHeadings = (document: string): HeadingEntry[] => {
    const headings: HeadingEntry[] = []
    const lines = document.split('\n')
    let offset = 0
    let fenceChar: string | null = null
    let fenceLen = 0

    for (const line of lines) {
        const fenceMatch = FENCE_RE.exec(line)
        if (fenceMatch) {
            const run = fenceMatch[1]
            if (fenceChar === null) {
                fenceChar = run[0]
                fenceLen = run.length
            } else if (run[0] === fenceChar && run.length >= fenceLen) {
                fenceChar = null
                fenceLen = 0
            }
        } else if (fenceChar === null) {
            const headingMatch = ATX_HEADING_RE.exec(line)
            if (headingMatch) {
                const raw = (headingMatch[2] ?? '').trim().replace(/[ \t]+#+[ \t]*$/, '').trim()
                if (raw) {
                    headings.push({ level: headingMatch[1].length, text: raw, offset })
                }
            }
        }
        offset += line.length + 1
    }

    return headings
}

/**
 * Heading path effective at `position` in `document`, formatted as
 * `Outer > Inner > Current`. Returns '' when no heading precedes the position.
 *
 * Level jumps (H1 -> H3) keep the skipped levels absent: the stack only holds
 * headings that actually appeared, with deeper-or-equal levels popped on each push.
 *
 * @param document - full document text (or the parent segment containing the chunk).
 * @param position - character offset of the chunk start within `document`.
 */
export const headingPathAt = (document: string, position: number): string => {
    const stack: HeadingEntry[] = []
    for (const heading of extractHeadings(document)) {
        if (heading.offset > position) break
        while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
            stack.pop()
        }
        stack.push(heading)
    }
    return stack.map((h) => h.text).join(' > ')
}

/**
 * Heading paths for a batch of chunk texts that appear in order inside `document`.
 *
 * Offsets are resolved by sequential search from a moving cursor, so repeated chunk
 * texts (e.g. an identical 512-char window occurring twice) map to successive
 * occurrences rather than always the first. A chunk whose text cannot be located
 * (e.g. the splitter normalized whitespace) falls back to the cursor position, which
 * still yields the path of the preceding located chunk — a safe approximation.
 *
 * @param document - full document text (or the parent segment containing the chunks).
 * @param chunkTexts - chunk bodies in document order.
 */
export const headingPathsForChunks = (document: string, chunkTexts: string[]): string[] => {
    const headings = extractHeadings(document)
    const paths: string[] = []
    let cursor = 0
    let nextHeading = 0
    const stack: HeadingEntry[] = []

    const advanceStackTo = (position: number): void => {
        while (nextHeading < headings.length && headings[nextHeading].offset <= position) {
            const heading = headings[nextHeading++]
            while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
                stack.pop()
            }
            stack.push(heading)
        }
    }

    for (const chunkText of chunkTexts) {
        const found = document.indexOf(chunkText, cursor)
        const position = found >= 0 ? found : cursor
        if (found >= 0) {
            cursor = found + chunkText.length
        }
        advanceStackTo(position)
        paths.push(stack.map((h) => h.text).join(' > '))
    }

    return paths
}

/**
 * Markdown heading-path extraction for embedding prefixes (pure functions only).
 *
 * For a document in markdown, every position (e.g. a chunk start offset) has an
 * effective heading path: the stack of ATX headings (`#`, `##`, ...) that are open
 * at that point, outermost first. Long documents embed each child chunk with the
 * path prepended so a chunk keeps its section context without an LLM call.
 *
 * Code fences (``` or ~~~) are tracked with CommonMark rules: a backtick fence's
 * info string may not contain backticks, and a closing fence may be followed only
 * by whitespace. A `#` line inside a fenced block is code, not a heading.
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
/** Opening fence: backticks (info string without backticks) or tildes. */
const FENCE_OPEN_RE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/
/** Closing fence: same run, followed only by whitespace. */
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

const stripClosingHashes = (raw: string): string => raw.trim().replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim()

const applyHeading = (stack: HeadingEntry[], heading: HeadingEntry): void => {
    while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
        stack.pop()
    }
    stack.push(heading)
}

const formatStack = (stack: HeadingEntry[]): string => stack.map((h) => h.text).join(' > ')

/**
 * Scan a document once and return every ATX heading outside code fences, in order.
 * CRLF documents are handled: a trailing `\r` is stripped for matching while
 * offsets still refer to the original document.
 *
 * @param document - full document text.
 */
export const extractHeadings = (document: string): HeadingEntry[] => {
    const headings: HeadingEntry[] = []
    let offset = 0
    let fenceChar: string | null = null
    let fenceLen = 0

    for (const rawLine of document.split('\n')) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

        if (fenceChar !== null) {
            const closeMatch = FENCE_CLOSE_RE.exec(line)
            if (closeMatch) {
                const run = closeMatch[1]
                if (run[0] === fenceChar && run.length >= fenceLen) {
                    fenceChar = null
                    fenceLen = 0
                }
            }
        } else {
            const openMatch = FENCE_OPEN_RE.exec(line)
            if (openMatch) {
                const run = openMatch[1] ?? openMatch[2]
                fenceChar = run[0]
                fenceLen = run.length
            } else {
                const headingMatch = ATX_HEADING_RE.exec(line)
                if (headingMatch) {
                    const text = stripClosingHashes(headingMatch[2] ?? '')
                    if (text) {
                        headings.push({ level: headingMatch[1].length, text, offset })
                    }
                }
            }
        }
        offset += rawLine.length + 1
    }

    return headings
}

/**
 * Heading path effective at `position` for a pre-extracted heading list, formatted
 * as `Outer > Inner > Current`. Returns '' when no heading precedes the position.
 * Level jumps (H1 -> H3) keep the skipped levels absent.
 */
export const headingPathFromHeadings = (headings: HeadingEntry[], position: number): string => {
    const stack: HeadingEntry[] = []
    for (const heading of headings) {
        if (heading.offset > position) break
        applyHeading(stack, heading)
    }
    return formatStack(stack)
}

/**
 * Heading path effective at `position` in `document`, formatted as
 * `Outer > Inner > Current`. Returns '' when no heading precedes the position.
 */
export const headingPathAt = (document: string, position: number): string =>
    headingPathFromHeadings(extractHeadings(document), position)

/**
 * Heading paths for a batch of chunk texts that appear in order inside `document`.
 *
 * Offsets are resolved by sequential search from a moving cursor that only advances
 * past the *start* of each located chunk (`found + 1`), so overlap between adjacent
 * chunks (parent/child splitters use overlap) still maps every chunk to its true
 * start rather than skipping ahead. Repeated chunk texts map to successive
 * occurrences. A chunk whose text cannot be located (e.g. the splitter normalized
 * whitespace) falls back to the cursor position, which still yields the path of
 * the preceding located chunk — a safe approximation.
 *
 * @param document - full document text (or the parent segment containing the chunks).
 * @param chunkTexts - chunk bodies in document order.
 * @param startOffset - offset in `document` where the search for the first chunk begins.
 */
export const headingPathsForChunksWithHeadings = (
    document: string,
    headings: HeadingEntry[],
    chunkTexts: string[],
    startOffset = 0
): string[] => {
    const paths: string[] = []
    let cursor = startOffset
    let nextHeading = 0
    const stack: HeadingEntry[] = []

    const advanceStackTo = (position: number): void => {
        while (nextHeading < headings.length && headings[nextHeading].offset <= position) {
            applyHeading(stack, headings[nextHeading++])
        }
    }

    for (const chunkText of chunkTexts) {
        const found = document.indexOf(chunkText, cursor)
        const position = found >= 0 ? found : cursor
        if (found >= 0) {
            cursor = found + 1
        }
        advanceStackTo(position)
        paths.push(formatStack(stack))
    }

    return paths
}

export const headingPathsForChunks = (document: string, chunkTexts: string[], startOffset = 0): string[] =>
    headingPathsForChunksWithHeadings(document, extractHeadings(document), chunkTexts, startOffset)

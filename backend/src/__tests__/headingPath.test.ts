import { extractHeadings, headingPathAt, headingPathsForChunks } from '../lib/headingPath'
import { buildContextualContent, HEADING_PATH_PREFIX_ENABLED } from '../memoProcessingServer/memoOperations'

const DOC = [
    '문서 도입부입니다. 헤딩이 아직 없습니다.',
    '',
    '# 개요',
    '',
    '시스템 개요 본문입니다.',
    '',
    '## 설치',
    '',
    '설치 절차 본문입니다.',
    '',
    '### 요구사항',
    '',
    '요구사항 본문입니다.',
    '',
    '## 사용법',
    '',
    '사용법 본문입니다.',
    '',
    '# 부록',
    '',
    '부록 본문입니다.',
].join('\n')

describe('headingPath', () => {
    describe('extractHeadings', () => {
        it('collects ATX headings with levels and offsets in order', () => {
            const headings = extractHeadings(DOC)
            expect(headings.map((h) => [h.level, h.text])).toEqual([
                [1, '개요'],
                [2, '설치'],
                [3, '요구사항'],
                [2, '사용법'],
                [1, '부록'],
            ])
            for (const h of headings) {
                expect(DOC.slice(h.offset)).toMatch(new RegExp(`^#{${h.level}} ${h.text}`))
            }
        })

        it('strips a closing hash run from heading text', () => {
            const headings = extractHeadings('# 제목 ##\n본문')
            expect(headings).toHaveLength(1)
            expect(headings[0].text).toBe('제목')
        })

        it('skips hash lines inside fenced code blocks', () => {
            const doc = ['# 진짜 헤딩', '', '```', '# 주석이 아닙니다', '## 코드', '```', '', '## 다음 헤딩', '본문'].join('\n')
            const headings = extractHeadings(doc)
            expect(headings.map((h) => h.text)).toEqual(['진짜 헤딩', '다음 헤딩'])
        })

        it('does not treat a fence opener line as a heading', () => {
            const headings = extractHeadings('```ts\n# 코멘트\n```\n# 실제\n본문')
            expect(headings.map((h) => h.text)).toEqual(['실제'])
        })

        it('does not close a fence on a line with an info string', () => {
            const doc = ['# 상위', '', '```', 'const x = 1', '```ts', '# 코드 주석', '```', '', '## 다음', '본문'].join('\n')
            expect(extractHeadings(doc).map((h) => h.text)).toEqual(['상위', '다음'])
        })

        it('does not open a fence for an inline triple-backtick paragraph', () => {
            const doc = ['```foo``` 설명 문장', '', '# 헤딩', '본문'].join('\n')
            expect(extractHeadings(doc).map((h) => h.text)).toEqual(['헤딩'])
        })

        it('handles tilde fences', () => {
            const doc = ['# 상위', '', '~~~', '# 코드', '~~~', '', '## 다음', '본문'].join('\n')
            expect(extractHeadings(doc).map((h) => h.text)).toEqual(['상위', '다음'])
        })

        it('handles CRLF line endings', () => {
            const doc = ['# 개요', '', '## 설치', '', '본문'].join('\r\n')
            const headings = extractHeadings(doc)
            expect(headings.map((h) => [h.level, h.text])).toEqual([
                [1, '개요'],
                [2, '설치'],
            ])
            expect(headingPathAt(doc, doc.indexOf('본문'))).toBe('개요 > 설치')
        })

        it('skips an empty heading made only of closing hashes', () => {
            expect(extractHeadings('# ###\n본문')).toEqual([])
            expect(extractHeadings('# C# 언어\n본문').map((h) => h.text)).toEqual(['C# 언어'])
        })

        it('returns an empty list for a document without headings', () => {
            expect(extractHeadings('헤딩 없이\n그냥 본문만 있습니다.')).toEqual([])
        })

        it('ignores lines that are not headings', () => {
            const doc = ['#해시태그처럼 붙은 줄', '', '본문 속 # 기호', '', '####### 일곱 개는 헤딩이 아님', '', '#정상'].join('\n')
            expect(extractHeadings(doc)).toEqual([])
        })
    })

    describe('headingPathAt', () => {
        it('propagates the heading stack to a nested section', () => {
            const requirements = DOC.indexOf('요구사항 본문입니다.')
            expect(headingPathAt(DOC, requirements)).toBe('개요 > 설치 > 요구사항')
        })

        it('pops deeper levels when a shallower heading appears', () => {
            const usage = DOC.indexOf('사용법 본문입니다.')
            expect(headingPathAt(DOC, usage)).toBe('개요 > 사용법')
        })

        it('resets the stack on a new top-level heading', () => {
            const appendix = DOC.indexOf('부록 본문입니다.')
            expect(headingPathAt(DOC, appendix)).toBe('부록')
        })

        it('returns an empty string before the first heading', () => {
            const intro = DOC.indexOf('문서 도입부입니다.')
            expect(headingPathAt(DOC, intro)).toBe('')
        })

        it('handles a skipped level (H1 -> H3) without inventing H2', () => {
            const doc = ['# 최상위', '', '### 깊은 헤딩', '', '깊은 본문'].join('\n')
            expect(headingPathAt(doc, doc.indexOf('깊은 본문'))).toBe('최상위 > 깊은 헤딩')
        })

        it('includes a heading that starts exactly at the position', () => {
            const atHeading = DOC.indexOf('# 개요')
            expect(headingPathAt(DOC, atHeading)).toBe('개요')
        })

        it('does not include a heading after the position', () => {
            const beforeInstall = DOC.indexOf('시스템 개요 본문입니다.')
            expect(headingPathAt(DOC, beforeInstall)).toBe('개요')
        })

        it('ignores headings inside code fences when building the path', () => {
            const doc = ['# 진짜', '', '```', '# 가짜', '```', '', '본문'].join('\n')
            expect(headingPathAt(doc, doc.indexOf('본문'))).toBe('진짜')
        })
    })

    describe('headingPathsForChunks', () => {
        it('assigns each in-order chunk the path of its section', () => {
            const chunks = ['문서 도입부입니다. 헤딩이 아직 없습니다.', '설치 절차 본문입니다.', '부록 본문입니다.']
            expect(headingPathsForChunks(DOC, chunks)).toEqual(['', '개요 > 설치', '부록'])
        })

        it('maps repeated chunk texts to successive occurrences', () => {
            const doc = ['# 첫 섹션', '', '반복되는 본문', '', '# 둘째 섹션', '', '반복되는 본문'].join('\n')
            expect(headingPathsForChunks(doc, ['반복되는 본문', '반복되는 본문'])).toEqual(['첫 섹션', '둘째 섹션'])
        })

        it('returns empty paths for a document without headings', () => {
            expect(headingPathsForChunks('본문 하나\n본문 둘', ['본문 하나', '본문 둘'])).toEqual(['', ''])
        })

        it('honours a start offset so a later parent does not rematch an earlier section', () => {
            const doc = ['# 첫 섹션', '', '공통 본문', '', '# 둘째 섹션', '', '공통 본문'].join('\n')
            const secondStart = doc.indexOf('# 둘째 섹션')
            expect(headingPathsForChunks(doc, ['공통 본문'], secondStart)).toEqual(['둘째 섹션'])
        })

        it('maps overlapping adjacent chunks to their true starts', () => {
            const doc = ['# 상위', '', '가나다라마바사아자차카타파하', '', '## 하위', '', '본문 끝부분입니다'].join('\n')
            const firstStart = doc.indexOf('가나다')
            const first = doc.slice(firstStart, firstStart + 20)
            const second = doc.slice(firstStart + 16, firstStart + 32)
            expect(second).toContain('## 하위')
            expect(headingPathsForChunks(doc, [first, second])).toEqual(['상위', '상위 > 하위'])
        })

        it('falls back to the cursor path when a chunk text is not found', () => {
            const doc = ['# 상위', '', '실제 본문입니다', '', '## 하위', '', '다음 본문입니다'].join('\n')
            expect(headingPathsForChunks(doc, ['실제 본문입니다', '문서에 없는 청크', '다음 본문입니다'])).toEqual([
                '상위',
                '상위',
                '상위 > 하위',
            ])
        })
    })
})

describe('buildContextualContent heading prefix', () => {
    it('keeps the legacy title-only format when no heading path is given', () => {
        expect(buildContextualContent('청크 본문', '문서 제목')).toBe('[제목: 문서 제목]\n---\n청크 본문')
    })

    it('combines title and heading path into one prefix line', () => {
        expect(buildContextualContent('청크 본문', '문서 제목', '개요 > 설치')).toBe('[제목: 문서 제목] > 개요 > 설치 ---\n청크 본문')
    })

    it('uses only the heading path when the title is missing', () => {
        expect(buildContextualContent('청크 본문', null, '개요 > 설치')).toBe('개요 > 설치 ---\n청크 본문')
    })

    it('returns the chunk unchanged when neither title nor heading path exists', () => {
        expect(buildContextualContent('청크 본문', null)).toBe('청크 본문')
        expect(buildContextualContent('청크 본문', '  ', '   ')).toBe('청크 본문')
    })

    it('defaults the heading prefix switch to enabled unless set to false', () => {
        const original = process.env.HEADING_PATH_PREFIX_ENABLED
        try {
            delete process.env.HEADING_PATH_PREFIX_ENABLED
            jest.resetModules()
            const fresh = require('../memoProcessingServer/memoOperations') as typeof import('../memoProcessingServer/memoOperations')
            expect(fresh.HEADING_PATH_PREFIX_ENABLED).toBe(true)
            process.env.HEADING_PATH_PREFIX_ENABLED = 'false'
            jest.resetModules()
            const off = require('../memoProcessingServer/memoOperations') as typeof import('../memoProcessingServer/memoOperations')
            expect(off.HEADING_PATH_PREFIX_ENABLED).toBe(false)
        } finally {
            if (original === undefined) delete process.env.HEADING_PATH_PREFIX_ENABLED
            else process.env.HEADING_PATH_PREFIX_ENABLED = original
            jest.resetModules()
        }
    })
})

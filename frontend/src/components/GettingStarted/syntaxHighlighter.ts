import PrismLight from 'react-syntax-highlighter/dist/esm/prism-light'
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash'
import csharp from 'react-syntax-highlighter/dist/esm/languages/prism/csharp'
import go from 'react-syntax-highlighter/dist/esm/languages/prism/go'
import javascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript'
import php from 'react-syntax-highlighter/dist/esm/languages/prism/php'
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python'
import ruby from 'react-syntax-highlighter/dist/esm/languages/prism/ruby'
import dracula from 'react-syntax-highlighter/dist/esm/styles/prism/dracula'

// Register only the snippet languages: the default `Prism` export bundles every Prism language.
PrismLight.registerLanguage('bash', bash)
PrismLight.registerLanguage('csharp', csharp)
PrismLight.registerLanguage('go', go)
PrismLight.registerLanguage('javascript', javascript)
PrismLight.registerLanguage('php', php)
PrismLight.registerLanguage('python', python)
PrismLight.registerLanguage('ruby', ruby)

export { PrismLight as SyntaxHighlighter, dracula }

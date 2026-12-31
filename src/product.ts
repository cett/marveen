// The one source of the product's name and repository: product.json at the repository root. Installers and
// scripts read the same file, so a rename is one edit. Internal identifiers (env names, units, database) do not
// come from here and do not follow a rename.
import { createRequire } from 'node:module'

export interface Product {
  /** The name people see. BRAND_NAME and BOT_NAME in the environment go before it. */
  readonly displayName: string
  /** https://github.com/<owner>/<repo>, without a trailing slash or ".git". */
  readonly repoUrl: string
}

const REPO_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const CONTROL_CHAR_RE = /\p{Cc}/u

/**
 * Validates the parsed product.json and throws on anything else. The name ends up in one-line places (an .env
 * assignment, a unit description), so it may not be blank, padded or hold a control character such as a newline.
 */
export function parseProduct(raw: unknown): Product {
  const { displayName, repoUrl } = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (typeof displayName !== 'string' || displayName === '' || displayName !== displayName.trim() || CONTROL_CHAR_RE.test(displayName)) {
    throw new Error('product.json: "displayName" must be a non-empty single line without surrounding spaces')
  }
  if (typeof repoUrl !== 'string' || !REPO_URL_RE.test(repoUrl) || repoUrl.endsWith('.git')) {
    throw new Error('product.json: "repoUrl" must be https://github.com/<owner>/<repo>')
  }
  return { displayName, repoUrl }
}

// require(), not fs: the path is relative to this module, so it is the same file from src/ and from dist/, and
// a test that mocks node:fs still gets the real product.
export const PRODUCT: Product = parseProduct(createRequire(import.meta.url)('../product.json'))

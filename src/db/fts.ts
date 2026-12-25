// Full-text search helpers: the tokenizer of the free-form queries and the PostgreSQL spellings built on it
// (the generated tsvector of migration 0004, phraseto_tsquery, GIN).

// Split a free-form user query into safe search tokens: lowercase, letters and digits only, so no tsquery operator
// can enter. The number and the length of the tokens are capped to bound the query cost (an arbitrary-length
// prefix expansion could make a single request scan the entire index).
export function ftsTokens(query: string): string[] {
  const MAX_TOKENS = 20
  const MAX_TOKEN_LEN = 64
  const sanitized = query
    .toLowerCase()
    // Replace punctuation with a space (not delete) so "rank-check" / "serper.dev"
    // become two words (rank + check), instead of fusing into a single unfindable
    // token "rankcheck".
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
  if (!sanitized) return []
  return sanitized
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, MAX_TOKENS)
    .map((t) => t.slice(0, MAX_TOKEN_LEN))
}

// -- The queries on the generated tsvector of migration 0004 ------------------------------------------------------------

/** The regconfig of the full-text search (migration 0003), as SQL text: a constant, never user input. */
export const PG_FTS_CONFIG = "'public.marveen_fts'"

/**
 * Multiplier of the PostgreSQL rank: ts_rank is about 0..0.6, so an uncalibrated recency blend
 * would lean toward recency. ONE constant, calibrated by the recall harness (c9); 1 until then.
 */
export const PG_RANK_SCALE = 1

/**
 * The ts_rank normalization bitmask (PostgreSQL): 0 = none, 1 = divide by 1+log(document length), 2 = divide by document
 * length, 8 = divide by the number of unique words, 32 = rank / (rank + 1). ONE constant for every PostgreSQL ranking query
 * (memories, recall, workspace documents); calibrated by the recall harness (step 6a): 1 (divide by document length).
 */
export const PG_RANK_NORMALIZATION = 1

/**
 * The negated, scaled PostgreSQL rank of one tsvector against one tsquery expression (lower is better).
 * `vec` and `query` are SQL expressions (column names, bind placeholders); the constants are interpolated, never user input.
 */
export function pgRankSql(vec: string, query: string): string {
  return `-(ts_rank('{1,1,1,1}', ${vec}, ${query}, ${PG_RANK_NORMALIZATION}) * ${PG_RANK_SCALE})`
}

/**
 * The tsquery text of the tokens of ftsTokens: every token prefix-matched, the tokens AND-ed. `weight` restricts
 * the match to one weight (the chat search: content, weight A). The tokens are letters and digits only (ftsTokens
 * sanitizes them), so no tsquery operator can enter; the text is still passed as a bind parameter. null when no token.
 */
export function ftsPgTsQuery(tokens: string[], weight?: 'A'): string | null {
  if (tokens.length === 0) return null
  return tokens.map((t) => (weight ? `${t}:${weight}*` : `${t}:*`)).join(' & ')
}

// -- PostgreSQL phrase and word search (phase 3, 6a W2): the one candidate query and the one phrase check --------------

/**
 * The size (characters of the title and the content, bytes of an artifact body) up to which the phrase is checked by the
 * tsvector alone (phraseto). A character that is not a token (a separator) counts too: a token takes at most one position
 * per two characters, separator included, so the threshold allows at most about 16001 positions, under the tsvector
 * position ceiling 16383, and the phraseto is exact there. A longer row gets the text check (pgPhraseIn).
 * ONE constant: the text check costs linearly in the rows that take it (measured in the 6a report).
 */
export const PG_PHRASE_VERIFY_CHARS = 32000

/**
 * The candidate query of a text search: every lexeme of the normalized text, ANDed, NO positions. It is a superset of
 * the phrase: a phrase match needs all its lexemes, so the index never drops a row the phrase check would accept. A
 * phrase query (phraseto_tsquery) is position-dependent: past the tsvector position ceiling (16383) it never matches, so
 * it must not be the index condition. null when the text has no word (a blank or a punctuation-only text).
 */
export function pgCandidateTsq(text: string): { sql: string; params: unknown[] } | null {
  if (text.trim() === '') return null
  return { sql: `plainto_tsquery(${PG_FTS_CONFIG}, public.fts_norm(?))`, params: [text] }
}

/**
 * The words of a text search (the list search, the verification and the phrase branch of the workspace search): ONE source
 * for which words count. A word is split on whitespace; a word with no token after the normalizer (fts_norm keeps letters
 * and digits only: `!!!`, `|`, `&`, `-`, `~`) is no word and drops out, as SQLite drops it. The test is the SQL normalizer
 * itself (`trim(fts_norm(word)) = ''`), never a TypeScript copy of it. `cond` is the condition of one word; the result is the AND
 * of the guarded conditions, TRUE for no word. A text of no token at all is decided by the candidate (empty), not here.
 */
export function pgWordsAnd(q: string, cond: (word: string) => { sql: string; params: unknown[] }): { sql: string; params: unknown[] } {
  // one condition per DISTINCT word (the exact string, the order kept): the same condition ANDed twice is the same condition,
  // so a repeated word costs once. No case folding here: the SQL normalizer stays the only judge of a word.
  // The cost bound: the route caps q at 200 characters and statement_timeout ends a search that runs too long.
  const words = [...new Set(q.split(/\s+/).filter((w) => w.length > 0))]
  if (words.length === 0) return { sql: 'TRUE', params: [] }
  const parts = words.map((w) => {
    const c = cond(w)
    // fts_norm turns a run of non-alphanumerics into one space ('!!!' gives ' '), so the test trims first
    return { sql: `(trim(public.fts_norm(?)) = '' OR ${c.sql})`, params: [w, ...c.params] }
  })
  return { sql: parts.map((p) => p.sql).join(' AND '), params: parts.flatMap((p) => p.params) }
}

/**
 * The phrase check of one text part: true when the query, normalized the way the index normalizes (fts_norm, then the
 * accent and case fold of the config), is a whole-word run of the normalized text. `textSql` is an SQL expression of the
 * text (a column, or a CASE), checked on its own: the text of two parts is never run into one. The query is a bind
 * parameter; the text is never joined to another part.
 */
export function pgPhraseIn(textSql: string, query: string): { sql: string; params: unknown[] } {
  return {
    sql: `strpos(' ' || lower(public.unaccent(trim(public.fts_norm(${textSql})))) || ' ', ' ' || lower(public.unaccent(trim(public.fts_norm(?)))) || ' ') > 0`,
    params: [query],
  }
}

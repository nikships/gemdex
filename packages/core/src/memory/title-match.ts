import { queryTerms, RECALL_RRF_K, words } from '../utils/ranking';

/**
 * A body can score at most 2 / (k + 1), by leading both the dense and the
 * full-text branch. Weight 3 keeps the best full title match above that.
 */
const TITLE_WEIGHT = 3;
/** Titles covering less of the query than this are incidental overlap. */
const MIN_COVERAGE = 0.5;

/**
 * Score memories by how much of the query their title covers, weighting rare
 * words above common ones. Titles are not part of the indexed chunk text, so
 * without this a memory whose body omits its own subject (a bare token titled
 * "GitHub PAT") cannot be found. Returns the score to add per memory id.
 */
export function scoreTitleMatches(query: string, titles: ReadonlyMap<string, string>): Map<string, number> {
    const terms = queryTerms(query);
    if (terms.length === 0) return new Map();

    const parsed = Array.from(titles, ([id, title]) => ({ id, tokens: words(title) }));
    const documentFrequency = new Map(terms.map((term) => [term, 0]));
    for (const { tokens } of parsed) {
        for (const token of new Set(tokens)) {
            const count = documentFrequency.get(token);
            if (count !== undefined) documentFrequency.set(token, count + 1);
        }
    }
    const weights = new Map(Array.from(documentFrequency, ([term, count]) =>
        [term, Math.log(1 + parsed.length / (count + 1))]));
    const total = Array.from(weights.values()).reduce((sum, weight) => sum + weight, 0);

    const candidates = parsed.map(({ id, tokens }) => {
        const present = new Set(tokens);
        const matched = terms.filter((term) => present.has(term));
        return { id, tokens, matched, exact: matched.length === terms.length };
    });
    // A half-typed last word ("github pa") still names the title it begins, but
    // "github pat" must not promote "GitHub Paths" next to a real "GitHub PAT".
    const phrase = candidates.some(({ exact }) => exact) ? undefined : ` ${words(query).join(' ')}`;
    const matches = candidates.flatMap(({ id, tokens, matched, exact }) => {
        const begins = phrase !== undefined && ` ${tokens.join(' ')}`.includes(phrase);
        const coverage = exact || begins
            ? 1
            : matched.reduce((sum, term) => sum + weights.get(term)!, 0) / total;
        return coverage < MIN_COVERAGE ? [] : [{ id, coverage, density: matched.length / tokens.length }];
    });
    matches.sort((a, b) => b.coverage - a.coverage || b.density - a.density);
    return new Map(matches.map(({ id, coverage }, index) =>
        [id, TITLE_WEIGHT * coverage ** 2 / (RECALL_RRF_K + index + 1)]));
}

/** Same RRF constant as the text branches, so title scores share their scale. */
const TITLE_RRF_K = 100;
/**
 * A body can score at most 2 / (k + 1), by leading both the dense and the
 * full-text branch. Weight 3 keeps the best full title match above that.
 */
const TITLE_WEIGHT = 3;
/** Titles covering less of the query than this are incidental overlap. */
const MIN_COVERAGE = 0.5;

const STOPWORDS = new Set((
    'a about am an and are as at be by can could did do does find for from get had has have how i in is it its ' +
    'me my of on or our please show should that the their them there these this those to was we were what when ' +
    'where which who why will with would you your'
).split(' '));

function words(text: string): string[] {
    return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/**
 * Score memories by how much of the query their title covers, weighting rare
 * words above common ones. Titles are not part of the indexed chunk text, so
 * without this a memory whose body omits its own subject (a bare token titled
 * "GitHub PAT") cannot be found. Returns the score to add per memory id.
 */
export function scoreTitleMatches(query: string, titles: ReadonlyMap<string, string>): Map<string, number> {
    const all = [...new Set(words(query))];
    const meaningful = all.filter((word) => !STOPWORDS.has(word));
    const terms = meaningful.length > 0 ? meaningful : all;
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

    // A half-typed last word ("github pa") still names the title it begins.
    const phrase = ` ${words(query).join(' ')}`;
    const matches = parsed.flatMap(({ id, tokens }) => {
        const present = new Set(tokens);
        const matched = terms.filter((term) => present.has(term));
        const exact = matched.length === terms.length;
        const coverage = exact || ` ${tokens.join(' ')}`.includes(phrase)
            ? 1
            : matched.reduce((sum, term) => sum + weights.get(term)!, 0) / total;
        if (coverage < MIN_COVERAGE) return [];
        return [{ id, coverage, exact, density: matched.length / tokens.length }];
    });
    matches.sort((a, b) =>
        b.coverage - a.coverage || Number(b.exact) - Number(a.exact) || b.density - a.density);
    return new Map(matches.map(({ id, coverage }, index) =>
        [id, TITLE_WEIGHT * coverage ** 2 / (TITLE_RRF_K + index + 1)]));
}

/**
 * Reciprocal Rank Fusion constant for memory recall. Small on purpose: with a
 * large constant, first and fiftieth place score almost the same, so a passage
 * that is mediocre in both branches buries the best hit of either one.
 */
export const RECALL_RRF_K = 5;

const STOPWORDS = new Set((
    'a about am an and are as at be by can could did do does find for from get had has have how i in is it its ' +
    'me my of on or our please show should that the their them there these this those to was we were what when ' +
    'where which who why will with would you your'
).split(' '));

export function words(text: string): string[] {
    return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** Distinct query words that carry meaning, or all of them when none do. */
export function queryTerms(query: string): string[] {
    const all = [...new Set(words(query))];
    const meaningful = all.filter((word) => !STOPWORDS.has(word));
    return meaningful.length > 0 ? meaningful : all;
}

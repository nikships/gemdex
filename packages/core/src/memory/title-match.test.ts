import { scoreTitleMatches } from './title-match';

function rank(query: string, titles: string[]): string[] {
    const scores = scoreTitleMatches(query, new Map(titles.map((title) => [title, title])));
    return Array.from(scores.entries()).sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

describe('scoreTitleMatches', () => {
    const common = Array.from({ length: 20 }, (_, i) => `GitHub workflow ${i}`);

    it('keeps a title that misses one query word but drops ones sharing only a common word', () => {
        expect(rank('github pat token', ['GitHub PAT', ...common])).toEqual(['GitHub PAT']);
    });

    it('prefers the title most focused on the query', () => {
        expect(rank('pat', ['Rotate the PAT in CI', 'PAT', 'Compatibility'])).toEqual(['PAT', 'Rotate the PAT in CI']);
    });

    it('completes a half-typed word only when no title has the whole word', () => {
        expect(rank('github pa', ['GitHub PAT', ...common])).toEqual(['GitHub PAT']);
        expect(rank('github pat', ['GitHub Paths', 'GitHub PAT', ...common])).toEqual(['GitHub PAT']);
    });

    it('scores nothing for a query without words', () => {
        expect(rank('?!', ['GitHub PAT'])).toEqual([]);
    });
});

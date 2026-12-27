import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLiteRtStatus, liteRtRoot } from './litert-install';

it('keeps using a runtime installed before the worker shipped with the package', () => {
    const home = mkdtempSync(join(tmpdir(), 'gemdex-litert-install-'));
    try {
        mkdirSync(liteRtRoot(home));
        writeFileSync(join(liteRtRoot(home), 'installed'), '7313f8e0b84757f5');
        expect(getLiteRtStatus(home).installed).toBe(true);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

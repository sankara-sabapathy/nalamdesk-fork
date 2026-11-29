import { buildSync } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const desktopDir = join(root, '..', '..', 'desktop');

/**
 * Bundles the front door into build/frontdoor/index.js and copies the
 * NalamDesk browser UI next to it (build it first: `npm run build:web` in
 * desktop/). Returns the directory the Web Function runs from.
 */
export function bundleFrontDoor(webDir = join(desktopDir, 'dist', 'nalamdesk', 'browser')): string {
    if (!existsSync(join(webDir, 'index.html'))) {
        throw new Error(`${webDir} has no index.html. Run \`npm run build:web\` in desktop/ first.`);
    }
    const outDir = join(root, 'build', 'frontdoor');
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    buildSync({
        entryPoints: [join(root, 'src', 'server.ts')],
        outfile: join(outDir, 'index.js'),
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        minify: true,
        legalComments: 'none',
        logLevel: 'warning'
    });
    writeFileSync(join(outDir, 'package.json'), '{"type":"commonjs"}\n');
    cpSync(webDir, join(outDir, 'web'), { recursive: true, filter: (source) => !source.endsWith('.map') });
    return outDir;
}

import fs from 'node:fs';
import path from 'node:path';
import { mutationBridgePlugin } from './scripts/mutation-vite-plugin.mjs';
import { sourceCoveragePlugin } from './scripts/coverage-vite-plugin.mjs';
import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

const copyVersionManifestPlugin = () => ({
    name: 'slate-copy-version-manifest',
    writeBundle() {
        const src = fileURLToPath(new URL('./slate-version.json', import.meta.url));
        const dest = fileURLToPath(new URL('./dist/version.json', import.meta.url));
        if (fs.existsSync(src)) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
        }
    },
});

// Builds the landing page and the harness webview served by the VS Code extension and web demo from dist/.
export default defineConfig({
    root: 'src',
    base: './',
    plugins: [sourceCoveragePlugin(), mutationBridgePlugin(), copyVersionManifestPlugin()],
    publicDir: '../design-tokens/build',
    build: {
        outDir: '../dist',
        emptyOutDir: true,
        rollupOptions: {
            input: {
                index: fileURLToPath(new URL('./src/index.html', import.meta.url)),
                harness: fileURLToPath(new URL('./src/harness.html', import.meta.url)),
            },
        },
    },
})

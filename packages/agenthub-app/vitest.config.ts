import { defineConfig } from 'vitest/config'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import coverageBaseline from './coverage-baseline.json'

export default defineConfig({
    plugins: [{
        name: 'metro-static-assets',
        enforce: 'pre',
        transform(code, id) {
            if (!id.endsWith('.tsx') && !id.endsWith('mermaidNativeAsset.native.ts') && !id.endsWith('mermaidNativeAsset.ts')) return;
            // Resolve Metro's platform-specific CommonJS imports through Vite's TS loader.
            if (id.endsWith('/SessionActionsNativeMenu.tsx')) {
                const imports = new Map<string, string>();
                const body = code.replace(/require\('\.\/SessionActionsNativeMenu\.(ios|android|web)'\)/g, (_, platform) => {
                    imports.set(platform, `import * as menu_${platform} from './SessionActionsNativeMenu.${platform}';`);
                    return 'menu_' + platform;
                });
                return [...imports.values(), body].join('\n');
            }
            return code.replace(/require\(['"]@\/(assets\/[^'"]+\.(?:png|ttf|mermaidjs))['"]\)/g, (_, asset) => {
                if (!existsSync(resolve('sources', asset))) throw new Error('Missing Metro asset ' + asset);
                return JSON.stringify(asset);
            });
        },
    }],
    test: {
        globals: false,
        environment: 'node',
        include: ['sources/**/*.{spec,test}.ts'],
        coverage: {
            provider: 'v8',
            include: ['sources/**/*.{ts,tsx}'],
            reporter: ['text', 'json-summary', 'html', 'lcov'],
            exclude: [
                'sources/**/*.{spec,test,appspec}.ts',
                'sources/**/*.d.ts',
                'sources/theme.gen.ts',
                'sources/dev/**',
                'sources/app/(app)/dev/**',
                'sources/testing/**',
            ],
            thresholds: {
                statements: coverageBaseline.coverage.statements,
                branches: coverageBaseline.coverage.branches,
                functions: coverageBaseline.coverage.functions,
                lines: coverageBaseline.coverage.lines,
            },
        },
    },
    resolve: {
        alias: {
            '@': resolve('./sources'),
        },
    },
})

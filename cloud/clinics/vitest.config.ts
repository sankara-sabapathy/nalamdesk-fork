import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['test/**/*.spec.ts'],
        environment: 'node',
        // Synthesizing the stack bundles nothing, but the CDK is slow to load.
        testTimeout: 60_000
    }
});

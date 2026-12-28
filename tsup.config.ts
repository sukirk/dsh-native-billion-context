import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  target: 'node20',
  dts: true,
  clean: true,
  sourcemap: false,
  splitting: false,
  // The compression core is framework-free; inline it so the installed
  // package never depends on a nested acp-kernel resolution.
  noExternal: ['acp-kernel'],
  external: [/^@deepseek-ai\//],
})

import { build } from 'esbuild';
import path from 'node:path';

await build({
  entryPoints: ['src/game-engine/tutorial-sandbox.ts'],
  outfile: 'static/tutorial-engine.js',
  bundle: true,
  minify: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  globalName: 'RokaTutorialEngine',
  alias: { 'node:crypto': path.resolve('src/game-engine/browser-crypto.js') },
});

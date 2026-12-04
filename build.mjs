import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const OUT_DIR = join('dist', 'transcriber@arb');

mkdirSync(OUT_DIR, { recursive: true });

const sharedOptions = {
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['gi://*', 'resource://*'],
  logLevel: 'info',
};

const entryPoints = [
  { in: 'src/extension.ts', out: join(OUT_DIR, 'extension.js') },
  { in: 'src/prefs.ts', out: join(OUT_DIR, 'prefs.js') },
];

for (const entry of entryPoints) {
  if (!existsSync(entry.in)) {
    throw new Error(`Missing build entry point: ${entry.in}`);
  }
  await build({
    ...sharedOptions,
    entryPoints: [entry.in],
    outfile: entry.out,
  });
}

copyFileSync('metadata.json', join(OUT_DIR, 'metadata.json'));

if (existsSync('stylesheet.css')) {
  copyFileSync('stylesheet.css', join(OUT_DIR, 'stylesheet.css'));
}

const compiledSchema = join('schemas', 'gschemas.compiled');
if (existsSync(compiledSchema)) {
  const outSchemasDir = join(OUT_DIR, 'schemas');
  mkdirSync(outSchemasDir, { recursive: true });
  copyFileSync(
    join('schemas', 'org.gnome.shell.extensions.transcriber.gschema.xml'),
    join(outSchemasDir, 'org.gnome.shell.extensions.transcriber.gschema.xml'),
  );
  copyFileSync(compiledSchema, join(outSchemasDir, 'gschemas.compiled'));
}

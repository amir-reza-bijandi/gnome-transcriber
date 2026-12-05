import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const OUT_DIR = join('dist', 'transcriber@arb');

mkdirSync(OUT_DIR, { recursive: true });

const manifest = readFileSync('helper/Cargo.toml', 'utf8');
const packageSection = manifest.split(/^\[package\]$/m)[1]?.split(/^\[/m)[0];
const helperVersion = packageSection?.match(/^version\s*=\s*"([^"]+)"$/m)?.[1];
if (!helperVersion) throw new Error('Missing helper package version');

const sharedOptions = {
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  define: { TRANSCRIBER_HELPER_VERSION: JSON.stringify(helperVersion) },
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

const schemaName = 'org.gnome.shell.extensions.transcriber.gschema.xml';
const outSchemasDir = join(OUT_DIR, 'schemas');
mkdirSync(outSchemasDir, { recursive: true });
copyFileSync(join('schemas', schemaName), join(outSchemasDir, schemaName));

execFileSync('glib-compile-schemas', [outSchemasDir]);

// Older local builds staged the native helper inside the extension.
rmSync(join(OUT_DIR, 'bin', 'transcriber-helper'), { force: true });

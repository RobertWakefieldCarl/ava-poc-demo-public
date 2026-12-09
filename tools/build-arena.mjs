#!/usr/bin/env node
/**
 * Build the Arena AI library layout from this skill.
 *
 * Arena requires every shipped file to sit in the package root, with no subfolders and no
 * parent-relative paths anywhere in the content. This skill is nested, so rather than keep a
 * second flattened copy by hand — which would drift from the real one within a release or two —
 * the flat layout is generated. The nested tree stays the only source of truth.
 *
 * Writes arena/ava-poc-demo/. Validate and zip it with the arena-zip skill's PowerShell scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.dirname(HERE);
const NAME = 'ava-poc-demo';
const OUT = path.join(SRC, 'arena', NAME);

// Arena rejects a bare number here, so the frontmatter quotes it; the quotes are not the version.
const VERSION = (fs.readFileSync(path.join(SRC, 'SKILL.md'), 'utf8')
  .match(/^\s*version:\s*["']?([^"'\s]+)["']?\s*$/m) || [])[1];
if (!VERSION) throw new Error('no version in the SKILL.md frontmatter');

/**
 * Everything that ships, by its path in the nested tree. The basename becomes the flat name, so
 * these must stay unique — the build fails loudly below rather than silently overwriting.
 *
 * Deliberately absent: secrets/ (Arena is a public library and ships no key — every consumer
 * brings their own), references/distributing.md (it describes running a private team repo with a
 * sealed shared key, which is the opposite of how an Arena consumer gets a key), the unit test,
 * and .gitignore.
 */
const SHIP = [
  'SKILL.md',
  // The package's landing page. Kept separate from the repo's own README, which documents
  // cloning this nested tree and would be wrong in a flat, installer-based package.
  'tools/arena-readme.md',
  'assets/recording-template.json',
  'references/after-contact.md',
  'references/branding-capture.md',
  'references/navigator.md',
  'references/recording-guide.md',
  'references/speech-engines.md',
  'references/voice-video.md',
  'scripts/after-contact.mjs',
  'scripts/build-voice-video.mjs',
  'scripts/capture-customer-page.mjs',
  'scripts/credentials.mjs',
  'scripts/generate-demo.mjs',
  'scripts/package-demo.mjs',
  'scripts/verify-demo.mjs',
  'scripts/lib/playwright.mjs',
  'scripts/lib/secrets.mjs',
  'scripts/lib/sigv4.mjs',
  'scripts/lib/tts.mjs',
  'scripts/lib/voice-tags.mjs',
  'scripts/lib/zip-demo.mjs',
  'scripts/voice/pick-voices.mjs',
  'scripts/voice/plan-scenes.mjs',
  'scripts/voice/render-call.mjs',
  'scripts/voice/synth-call.mjs',
  'scripts/voice/template/app.js',
  'scripts/voice/template/styles.css',
  'scripts/voice/template/video.html',
];

/**
 * Sibling skills this one links to. Arena wants the name in bold, not a path that cannot resolve.
 * The depth varies: SKILL.md climbs one level, a file under references/ climbs two.
 */
const SIBLING_LINK = /\[([^\]]+)\]\((?:\.\.\/)+([a-z0-9-]+)\/SKILL\.md\)/g;

/** Code that reaches across the nested layout. Each is load-bearing, so each is rewritten by hand. */
function rewriteCode(text, base) {
  let out = text
    .replace(/(['"])\.\.?\/lib\//g, '$1./')
    .replace(/(['"])\.\.?\/voice\//g, '$1./')
    // Commands and comments that tell the reader where a file lives. Safe to collapse wholesale:
    // nothing resolves a path at runtime through a literal "scripts/" prefix.
    .replace(/scripts\/(?:lib|voice)?\/?/g, '');
  if (base === 'render-call.mjs') {
    // The engine files land beside this script instead of in their own template folder.
    out = out.replace("const TEMPLATE = path.join(HERE, 'template');", 'const TEMPLATE = HERE;');
  }
  if (base === 'build-voice-video.mjs') {
    out = out.replace(/(run|runCapture)\('voice\//g, "$1('");
  }
  if (base === 'credentials.mjs') {
    // No sealed key ships to Arena, so there is no secrets folder to look in. Pointing at the
    // root keeps `bootstrap`'s "no sealed key at ..." message truthful rather than inventing a path.
    out = out.replace("path.join(SKILL_DIR, 'secrets', `${name}.sealed.json`)",
      'path.join(SKILL_DIR, `${name}.sealed.json`)');
  }
  return out;
}

/** Prose paths. Everything the reader is told to open or run is now a basename. */
function rewriteDocs(text) {
  return text
    .replace(SIBLING_LINK, '**$2**')
    .replace(/\[([^\]]*)\]\((?:references|assets)\/([^)]+)\)/g, '[$1]($2)')
    .replace(/(?:references|assets)\//g, '')
    .replace(/scripts\/(?:lib|voice\/template|voice)\//g, '')
    .replace(/scripts\//g, '')
    // A leading-dot folder reads as a relative path to the Arena linter and to a new reader.
    .replace(/\.ava-lifecycle\//g, 'LIFECYCLE_DIR/');
}

/** The one row that pointed at a reference this package deliberately does not ship. */
function repointDistributing(text) {
  return text.replace(
    /\| Sharing the skill and its API key with a team \| \[[^\]]+\]\([^)]+\) \|\n/,
    '| Storing the ElevenLabs key this skill needs | [README.md](README.md) |\n'
  );
}

// Emptied rather than removed. Windows refuses to rmdir a folder anything still has open — a
// shell that was cd'd here, an editor, a scanner — and a stale build is a worse failure mode than
// a locked one, so clear the contents and leave the directory itself alone.
fs.mkdirSync(OUT, { recursive: true });
for (const entry of fs.readdirSync(OUT)) {
  fs.rmSync(path.join(OUT, entry), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** The flat name a source file ships under, where it differs from its basename. */
const RENAME = { 'arena-readme.md': 'README.md' };

const written = new Map();
for (const rel of SHIP) {
  const base = RENAME[path.basename(rel)] || path.basename(rel);
  if (written.has(base)) throw new Error(`flattening collision: ${rel} and ${written.get(base)}`);
  written.set(base, rel);

  let text = fs.readFileSync(path.join(SRC, rel), 'utf8');
  if (/\.(mjs|js)$/.test(base)) text = rewriteCode(text, base);
  if (base.endsWith('.md')) text = rewriteDocs(text);
  if (base === 'SKILL.md') text = repointDistributing(text);
  fs.writeFileSync(path.join(OUT, base), text);
}

const install = {
  'install.ps1': `#!/usr/bin/env pwsh
# Copy this skill folder to the destination you supply. Run from the extracted folder.
param(
  [Parameter(Mandatory = $true)]
  [string]$DestinationRoot
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path (Join-Path $PSScriptRoot "SKILL.md"))) {
  throw "SKILL.md must sit beside install.ps1."
}
Copy-Item -Recurse -Force $PSScriptRoot $DestinationRoot
Write-Host "Installed ${NAME} to $DestinationRoot"
Write-Host "The voice channel needs an ElevenLabs key: node credentials.mjs set elevenlabs"
`,
  'install.sh': `#!/usr/bin/env bash
# Copy this skill folder. Set DESTINATION_ROOT to the target folder, then run from the skill folder.
set -euo pipefail
if [ ! -f "SKILL.md" ]; then
  echo "error: run install.sh from inside the ${NAME} folder." >&2
  exit 1
fi
if [ -z "\${DESTINATION_ROOT:-}" ]; then
  echo "error: set DESTINATION_ROOT to the install target folder." >&2
  exit 1
fi
rm -rf "\$DESTINATION_ROOT"
cp -R "\$(pwd)" "\$DESTINATION_ROOT"
echo "Installed ${NAME} to \$DESTINATION_ROOT"
echo "The voice channel needs an ElevenLabs key: node credentials.mjs set elevenlabs"
`,
};
for (const [base, text] of Object.entries(install)) fs.writeFileSync(path.join(OUT, base), text);

// The Arena catalog card. It sits in the package root but is deliberately absent from the
// manifest: the packager reads it to write the library description beside the zip, and shipping
// it inside the zip as well would put marketing prose in an installed skill folder.
fs.copyFileSync(path.join(SRC, 'tools/library-description.md'), path.join(OUT, 'library-description.md'));

const manifest = {
  name: NAME,
  version: VERSION,
  description:
    'Records a conversation against a published AVA and renders it as a branded customer demo '
    + 'page and a narrated call video. Voice channel requires your own text-to-speech key — '
    + 'ElevenLabs, AWS, Google, Cartesia, Deepgram or Azure.',
  author: 'Stern (custom)',
  license: 'Internal redistribution; not an official Genesys release.',
  requires: {
    skills: ['ava-build', 'ava-test'],
    tools: [
      'ava-harness MCP for the cicero_* recording tools',
      'Node.js 22+',
      'Playwright with Chromium',
      'ffmpeg on PATH (voice channel)',
      'A speech-engine API key, supplied by the consumer (voice channel)',
    ],
    optional: ['ava-navigator', 'ava-critique', 'ava-evaluate', 'axl-takehome'],
  },
  install: {
    target: `skills folder named ${NAME} under your IDE base`,
    scripts: { windows: 'install.ps1', unix: 'install.sh' },
  },
  files: [...written.keys(), ...Object.keys(install), 'MANIFEST.json'].sort(),
};
fs.writeFileSync(path.join(OUT, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);

/**
 * The same content rules the Arena validator applies, run here so a failure names the line rather
 * than only the file. The drive-path rule is the one that surprises people: it is a bare
 * letter-colon-backslash, so an ordinary `keystore:\n` inside a JS string trips it.
 */
const RULES = [
  [/\.\.[/\\]/, 'parent-relative path'],
  [/[A-Za-z]:\\/, 'reads as a Windows drive path'],
  [/%USERPROFILE%|\$HOME\/|~\//, 'home-directory path'],
];
let bad = 0;
for (const base of manifest.files) {
  fs.readFileSync(path.join(OUT, base), 'utf8').split(/\r?\n/).forEach((line, i) => {
    for (const [re, why] of RULES) {
      if (re.test(line)) { console.error(`  FAIL ${base}:${i + 1} ${why} — ${line.trim()}`); bad += 1; }
    }
  });
}
if (bad) {
  console.error(`build-arena: ${bad} Arena lint failure(s) — fix the source, then rebuild.`);
  process.exit(1);
}

console.log(`build-arena: ${NAME} v${VERSION} — ${manifest.files.length} files`);
console.log(`  ${OUT}`);

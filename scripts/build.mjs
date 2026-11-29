import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'output', 'chrome');
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));

await build({
  absWorkingDir: root,
  entryPoints: ['src/claude-audio.mjs'],
  bundle: true,
  format: 'iife',
  globalName: '__ahClaudeAudio',
  target: 'chrome109',
  minify: true,
  outfile: 'sites/claude-audio.js',
});

const files = new Set([
  'manifest.json',
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap((entry) => [...entry.js, ...(entry.css || [])]),
  ...manifest.web_accessible_resources.flatMap((entry) => entry.resources),
  'popup.js', 'popup.css', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'licenses/mediabunny-MPL-2.0.txt',
]);

// Validate every required file before producing the unpacked extension.
for (const file of files) {
  const contents = await readFile(path.join(root, file));
  if (file.endsWith('.js')) new Script(contents.toString(), { filename: file });
}
if (manifest.description.length > 132) throw new Error('Manifest description exceeds Chrome\'s 132-character limit');

for (const file of files) {
  const destination = path.join(output, file);
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(path.join(root, file), destination);
}
await writeFile(path.join(root, 'output', 'LOAD-IN-CHROME.txt'),
  'Open chrome://extensions, enable Developer mode, choose Load unpacked, and select:\n' + output + '\n');
console.log(`Chrome extension ready: ${output}\nLoad this folder with Chrome's Load unpacked button.`);

import {mkdir, cp, writeFile, stat} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';

const bundle = spawnSync(process.env.BUN_EXECUTABLE || 'bun', [
  'build', 'src/worker.mjs', '--target=browser', '--format=esm'
], {
  encoding: 'utf8',
  windowsHide: true,
  maxBuffer: 16 * 1024 * 1024
});
if (bundle.status !== 0) throw new Error(bundle.stderr || bundle.error?.message || 'Worker build failed');
if (!bundle.stdout.includes('fetch')) throw new Error('Worker entrypoint is missing fetch');

await mkdir('dist/server', {recursive: true});
await writeFile('dist/server/index.js', bundle.stdout, 'utf8');
const hosting = '.openai/hosting.json';
const config = await stat(hosting).catch(error => {
  if(error.code !== 'ENOENT')throw error;
});
if(config?.isFile()){
  await mkdir('dist/.openai', {recursive: true});
  await cp(hosting, 'dist/'+hosting);
}
console.log('Worker ESM build ready');

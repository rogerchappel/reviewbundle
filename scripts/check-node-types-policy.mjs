import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const matrix = workflow.match(/^\s+node-version:\s*\[([^\]]+)\]/m)?.[1];
const advertised = matrix?.split(',').map((version) => Number(version.trim()));
const major = Number(pkg.devDependencies?.['@types/node']?.match(/^\^(\d+)/)?.[1]);

if (!advertised?.length || advertised.some((version) => !Number.isInteger(version))) {
  throw new Error('CI must declare a numeric Node.js version matrix');
}
if (!Number.isInteger(major) || major < 1) {
  throw new Error('@types/node must use a caret range with an explicit major');
}
if (major !== 24) {
  throw new Error(`@types/node major ${major} is unsupported; use Node.js 24 typings until the CI matrix advances`);
}
const incompatible = advertised.filter((version) => major < version);
if (incompatible.length) {
  throw new Error(`@types/node major ${major} does not cover CI runtimes: Node.js ${incompatible.join(', ')}`);
}
console.log(`@types/node major ${major} covers CI Node.js matrix ${advertised.join(', ')}`);

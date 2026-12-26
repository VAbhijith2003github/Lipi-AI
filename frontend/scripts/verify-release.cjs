const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { version } = require('../package.json');

const directory = path.resolve(__dirname, '../dist-electron');
const installer = `Lipi-AI-Setup-${version}-x64.exe`;
const manifest = fs.readFileSync(path.join(directory, 'latest.yml'), 'utf8');
const hash = (file, algorithm, encoding) => createHash(algorithm)
  .update(fs.readFileSync(path.join(directory, file))).digest(encoding);

const digest = hash(installer, 'sha512', 'base64');
const fields = manifest.split(/\r?\n/);
if (!fields.includes(`version: ${version}`) || !fields.includes(`path: ${installer}`) ||
    !fields.includes(`sha512: ${digest}`)) {
  throw new Error('latest.yml does not match the Windows installer.');
}

const files = [installer, `${installer}.blockmap`, 'latest.yml'];
const sums = files.map(file => `${hash(file, 'sha256', 'hex')}  ${file}`);
fs.writeFileSync(path.join(directory, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
console.log(`Verified Windows updater assets for Lipi AI ${version}.`);

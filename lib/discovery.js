import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function writeDiscoveryAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(temporaryPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(temporaryPath, filePath);
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch { /* preserve original rename failure */ }
    throw error;
  }
}

export function removeDiscoveryIfOwned(filePath, pid, token) {
  try {
    const current = JSON.parse(readFileSync(filePath, 'utf8'));
    if (current.pid === pid && current.token === token) unlinkSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

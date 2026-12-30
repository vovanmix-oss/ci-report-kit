import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseJUnit, serializeJUnit } from './junit.js';
import { validateSarifLog } from './sarif.js';
import type { JUnitTestSuites, SarifLog } from './types.js';

export async function readSarifFile(filePath: string): Promise<SarifLog> {
  const raw = await readFile(filePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  const validation = validateSarifLog(parsed);
  if (!validation.valid) {
    const summary = validation.errors.map((e) => `${e.instancePath || '/'}: ${e.message}`).join('; ');
    throw new Error(`Invalid SARIF 2.1.0 file "${filePath}": ${summary}`);
  }
  return parsed as SarifLog;
}

export async function writeSarifFile(filePath: string, log: SarifLog): Promise<void> {
  const validation = validateSarifLog(log);
  if (!validation.valid) {
    const summary = validation.errors.map((e) => `${e.instancePath || '/'}: ${e.message}`).join('; ');
    throw new Error(`Refusing to write invalid SARIF 2.1.0 log: ${summary}`);
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(log, null, 2) + '\n', 'utf8');
}

export async function readJUnitFile(filePath: string): Promise<JUnitTestSuites> {
  const raw = await readFile(filePath, 'utf8');
  return parseJUnit(raw);
}

export async function writeJUnitFile(filePath: string, report: JUnitTestSuites): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, serializeJUnit(report), 'utf8');
}

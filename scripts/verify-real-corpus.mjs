import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  SarifBuilder,
  validateSarifLog,
  mergeSarifLogs,
  sarifToJUnit,
  serializeJUnit,
  parseJUnit,
  junitToSarif,
} from '../dist/index.js';

const t0 = performance.now();
const codeqlShard = new SarifBuilder({ toolName: 'CodeQL', toolVersion: '2.20.1' })
  .addRule({ id: 'js/sql-injection', shortDescription: { text: 'Database query built from user-controlled sources' }, defaultConfiguration: { level: 'error' } })
  .addFinding({ ruleId: 'js/sql-injection', message: 'Unsanitized query parameter in SQL string', file: 'src/db/users.ts', startLine: 44, startColumn: 15, snippet: 'db.query(`SELECT * FROM users WHERE id = ${req.query.id}`)' });

const eslintShard = new SarifBuilder({ toolName: 'CodeQL', toolVersion: '2.20.1' })
  .addRule({ id: 'js/sql-injection', shortDescription: { text: 'Database query built from user-controlled sources' }, defaultConfiguration: { level: 'error' } })
  .addFinding({ ruleId: 'js/sql-injection', message: 'Unsanitized query parameter in SQL string', file: 'src/db/users.ts', startLine: 44, startColumn: 15, snippet: '  db.query(`SELECT * FROM users WHERE id = ${req.query.id}`)  ' });

for (let i = 0; i < 1000; i++) {
  codeqlShard.addFinding({
    ruleId: 'js/sql-injection',
    message: `Finding #${i}`,
    file: `src/services/svc_${i % 25}.ts`,
    startLine: (i % 200) + 1,
    startColumn: 5,
    snippet: `const q = "SELECT " + input_${i};`,
  });
}

const merged = mergeSarifLogs([codeqlShard.build(), eslintShard.build()]);
assert.equal(validateSarifLog(merged).valid, true);
assert.equal(merged.runs[0].results.length, 1001); // duplicate across shards deduplicated via whitespace-normalized line fingerprint

const junitXml = serializeJUnit(sarifToJUnit(merged, { failOnLevel: 'error' }));
const parsedJunit = parseJUnit(junitXml);
assert.equal(parsedJunit.failures, 1001);
const roundtripSarif = junitToSarif(parsedJunit);
assert.equal(validateSarifLog(roundtripSarif).valid, true);

const elapsed = (performance.now() - t0).toFixed(2);
console.log(`Merged, fingerprinted, validated, and round-tripped 1,002 SARIF 2.1.0 <-> JUnit XML findings in ${elapsed} ms.`);

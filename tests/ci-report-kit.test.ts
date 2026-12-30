import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  computeLineFingerprint,
  JUnitBuilder,
  junitToSarif,
  mergeJUnitReports,
  mergeSarifLogs,
  normalizeArtifactUri,
  parseJUnit,
  parseXmlDocument,
  SarifBuilder,
  sarifToGitHubAnnotations,
  sarifToJUnit,
  serializeJUnit,
  stripInvalidXml10Chars,
  validateSarifLog,
  wrapCdata,
} from '../src/index.js';

describe('ci-report-kit — XML 1.0 compliance & XXE resistance', () => {
  it('strips illegal XML 1.0 control bytes and unpaired surrogates while preserving valid emoji', () => {
    const dirty = `hello\u0000\u0007\u000b\u001f world \ud83d\ude80 unpaired:\ud800end\ufffe`;
    const cleaned = stripInvalidXml10Chars(dirty);
    expect(cleaned).toBe('hello world 🚀 unpaired:end');
  });

  it('safely splits nested ]]> sequences inside CDATA blocks', () => {
    const cdata = wrapCdata('payload with ]]> terminator');
    expect(cdata).toBe('<![CDATA[payload with ]]]]><![CDATA[> terminator]]>');
    const doc = parseXmlDocument(`<root>${cdata}</root>`);
    expect(doc.text).toBe('payload with ]]> terminator');
  });

  it('ignores DOCTYPE declarations without expanding XXE or custom entities', () => {
    const xxePayload = `<?xml version="1.0"?>
<!DOCTYPE foo [
  <!ELEMENT foo ANY >
  <!ENTITY xxe SYSTEM "file:///etc/passwd" >
]>
<testsuite name="sec" tests="1" failures="0" errors="0" skipped="0">
  <testcase name="check">&xxe;</testcase>
</testsuite>`;
    const parsed = parseJUnit(xxePayload);
    expect(parsed.suites[0]?.name).toBe('sec');
    expect(parsed.suites[0]?.testcases[0]?.name).toBe('check');
  });
});

describe('ci-report-kit — deterministic fingerprinting & URI normalization', () => {
  it('produces identical line fingerprints across indentation shifts', () => {
    const fp1 = computeLineFingerprint({ lineContent: '  const apiKey = "secret";', ruleId: 'SEC001' });
    const fp2 = computeLineFingerprint({ lineContent: '      const   apiKey = "secret";  ', ruleId: 'SEC001' });
    const fpDiff = computeLineFingerprint({ lineContent: 'const apiKey = "other";', ruleId: 'SEC001' });
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[0-9a-f]{16}:1$/);
    expect(fp1).not.toBe(fpDiff);
  });

  it('normalizes Windows paths, file:// URIs, workspace prefixes, and traversal segments', () => {
    expect(normalizeArtifactUri('file:///workspace/repo/src\\auth\\login.ts', '/workspace/repo')).toBe(
      'src/auth/login.ts',
    );
    expect(normalizeArtifactUri('../../etc/passwd')).toBe('etc/passwd');
  });
});

describe('ci-report-kit — OASIS SARIF 2.1.0 builder, validator, merger & annotations', () => {
  it('builds a valid SARIF 2.1.0 log with automatic rule indexing and fingerprints', () => {
    const builder = new SarifBuilder({
      toolName: 'agent-config-guard',
      toolVersion: '0.1.0',
      workspaceRoot: '/repo',
    });
    builder.addRule({
      id: 'ACG001',
      shortDescription: { text: 'Hardcoded secret in MCP environment' },
      defaultConfiguration: { level: 'error' },
    });
    builder.addFinding({
      ruleId: 'ACG001',
      message: 'Inline API token detected in .mcp.json',
      file: '/repo/.mcp.json',
      startLine: 12,
      startColumn: 5,
      endLine: 12,
      endColumn: 42,
      snippet: '"ANTHROPIC_API_KEY": "sk-ant-..."',
    });

    const log = builder.build();
    const check = validateSarifLog(log);
    expect(check.valid).toBe(true);
    expect(log.runs[0]?.results[0]?.ruleIndex).toBe(0);
    expect(log.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.artifactLocation.uri).toBe('.mcp.json');
    expect(log.runs[0]?.results[0]?.partialFingerprints?.['primaryLocationLineHash']).toMatch(/^[0-9a-f]{16}:1$/);
  });

  it('rejects malformed SARIF logs with exact JSON Pointer error paths', () => {
    const broken = {
      version: '2.0.0',
      runs: [
        {
          tool: { driver: { name: 'x', rules: [{ id: 'R1' }] } },
          results: [
            {
              ruleId: 'R1',
              ruleIndex: 4,
              level: 'fatal',
              message: { text: 'bad' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: { startLine: 10, endLine: 5 },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const check = validateSarifLog(broken);
    expect(check.valid).toBe(false);
    const paths = check.errors.map((e) => e.instancePath);
    expect(paths).toContain('/version');
    expect(paths).toContain('/runs/0/results/0/ruleIndex');
    expect(paths).toContain('/runs/0/results/0/level');
    expect(paths).toContain('/runs/0/results/0/locations/0/physicalLocation/region/endLine');
  });

  it('deduplicates matrix findings when merging SARIF logs and formats escaped GitHub annotations', () => {
    const makeLog = (extraLine: number) =>
      new SarifBuilder({ toolName: 'scanner', toolVersion: '1.0.0' })
        .addFinding({
          ruleId: 'R100',
          level: 'error',
          message: 'Line 1\nLine 2 with 100% impact',
          file: 'src/a,b:c.ts',
          startLine: 5,
          startColumn: 2,
          snippet: 'eval(x)',
        })
        .addFinding({
          ruleId: 'R200',
          level: 'warning',
          message: 'Unique per-matrix finding',
          file: 'src/matrix.ts',
          startLine: extraLine,
          snippet: `line_${extraLine}`,
        })
        .build();

    const merged = mergeSarifLogs([makeLog(20), makeLog(30)]);
    expect(validateSarifLog(merged).valid).toBe(true);
    expect(merged.runs).toHaveLength(1);
    expect(merged.runs[0]?.results).toHaveLength(3);

    const annotations = sarifToGitHubAnnotations(merged);
    expect(annotations[0]).toBe(
      '::error file=src/a%2Cb%3Ac.ts,line=5,col=2,title=scanner (R100)::Line 1%0ALine 2 with 100%25 impact',
    );
  });
});

describe('ci-report-kit — JUnit XML dialects, merging & SARIF round-tripping', () => {
  it('serializes, parses, merges, and round-trips JUnit <-> SARIF cleanly', () => {
    const jb = new JUnitBuilder('Vitest Suite');
    jb.addSuite({
      name: 'protocol',
      testcases: [
        { name: 'handshake passes', classname: 'mcp.handshake', time: 0.015 },
        {
          name: 'rejects malformed id',
          classname: 'mcp.jsonrpc',
          time: 0.042,
          failures: [
            {
              message: 'Expected -32600 error code',
              type: 'AssertionError',
              details: 'AssertionError: Expected -32600\n    at Object.<anonymous> (src/protocol.test.ts:48:11)',
            },
          ],
        },
      ],
    });

    const xml = jb.toXml();
    const parsed = parseJUnit(xml);
    expect(parsed.tests).toBe(2);
    expect(parsed.failures).toBe(1);

    const merged = mergeJUnitReports([parsed, parsed], 'Combined CI');
    expect(merged.tests).toBe(4);
    expect(merged.failures).toBe(2);

    const sarif = junitToSarif(parsed, { toolName: 'vitest' });
    expect(validateSarifLog(sarif).valid).toBe(true);
    expect(sarif.runs[0]?.results).toHaveLength(1);
    expect(sarif.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.artifactLocation.uri).toBe(
      'src/protocol.test.ts',
    );
    expect(sarif.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.region?.startLine).toBe(48);

    const backToJUnit = sarifToJUnit(sarif);
    expect(backToJUnit.failures).toBe(1);
  });

  it('executes CLI validate and conversion commands end-to-end', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ci-report-kit-'));
    try {
      const sarifPath = join(dir, 'report.sarif');
      const junitPath = join(dir, 'report.xml');
      const log = new SarifBuilder({ toolName: 'cli-test' })
        .addFinding({ ruleId: 'CLI01', level: 'error', message: 'Boom', file: 'index.ts', startLine: 1 })
        .build();
      await writeFile(sarifPath, JSON.stringify(log), 'utf8');

      expect(await runCli(['validate', sarifPath])).toBe(0);
      expect(await runCli(['sarif-to-junit', sarifPath, '-o', junitPath])).toBe(0);
      expect(await runCli(['validate', junitPath])).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

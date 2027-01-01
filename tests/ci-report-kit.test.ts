import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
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
  sha256Hex,
  stripInvalidXml10Chars,
  validateSarifLog,
  wrapCdata,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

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

  it('rejects trailing garbage outside root, bare attributes without =, and protects __proto__ attributes', () => {
    expect(() => parseXmlDocument('<root/> trailing-garbage')).toThrow(/outside XML root/);
    expect(() => parseXmlDocument('leading-garbage <root/>')).toThrow(/outside XML root/);
    expect(() => parseXmlDocument('<root bareFlag/>')).toThrow(/missing "="/);

    const protoDoc = parseXmlDocument('<root __proto__="polluted" safe="ok"/>');
    expect(Object.getPrototypeOf(protoDoc.attributes)).toBeNull();
    expect(protoDoc.attributes['__proto__']).toBe('polluted');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('parses namespaced JUnit XML dialects cleanly', () => {
    const nsXml = `<?xml version="1.0"?>
<ns:testsuites xmlns:ns="http://junit.org" tests="1" failures="1" errors="0" skipped="0">
  <ns:testsuite name="suiteA" tests="1" failures="1" errors="0" skipped="0">
    <ns:testcase name="tc1" classname="pkg.A">
      <ns:failure message="boom"/>
    </ns:testcase>
  </ns:testsuite>
</ns:testsuites>`;
    const parsed = parseJUnit(nsXml);
    expect(parsed.tests).toBe(1);
    expect(parsed.failures).toBe(1);
    expect(parsed.suites[0]?.testcases[0]?.failures?.[0]?.message).toBe('boom');
  });
});

describe('ci-report-kit — deterministic fingerprinting & URI normalization', () => {
  it('produces identical line fingerprints across indentation shifts and computes SHA-256 digests', async () => {
    const fp1 = computeLineFingerprint({ lineContent: '  const apiKey = "secret";', ruleId: 'SEC001' });
    const fp2 = computeLineFingerprint({ lineContent: '      const   apiKey = "secret";  ', ruleId: 'SEC001' });
    const fpDiff = computeLineFingerprint({ lineContent: 'const apiKey = "other";', ruleId: 'SEC001' });
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[0-9a-f]{16}:1$/);
    expect(fp1).not.toBe(fpDiff);

    const sha = await sha256Hex('abc');
    expect(sha).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('normalizes Windows paths, file:// and file://localhost/ URIs, workspace prefixes, and traversal segments', () => {
    expect(normalizeArtifactUri('file:///workspace/repo/src\\auth\\login.ts', '/workspace/repo')).toBe(
      'src/auth/login.ts',
    );
    expect(normalizeArtifactUri('file://localhost/workspace/repo/src/a.ts', '/workspace/repo')).toBe('src/a.ts');
    expect(normalizeArtifactUri('file://localhost/workspace/repo/src/a.ts', 'file://localhost/workspace/repo')).toBe(
      'src/a.ts',
    );
    expect(normalizeArtifactUri('../../etc/passwd')).toBe('etc/passwd');
  });
});

describe('ci-report-kit — OASIS SARIF 2.1.0 builder, validator, merger & annotations', () => {
  it('builds a valid SARIF 2.1.0 log with originalUriBaseIds, automatic rule indexing, and fingerprints', () => {
    const builder = new SarifBuilder({
      toolName: 'agent-config-guard',
      toolVersion: '0.1.0',
      automationId: 'shard-1/',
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
    expect(log.runs[0]?.originalUriBaseIds?.['%SRCROOT%']).toBeDefined();
    expect(log.runs[0]?.automationDetails?.id).toBe('shard-1/');
    expect(log.runs[0]?.results[0]?.ruleIndex).toBe(0);
    expect(log.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.artifactLocation.uri).toBe('.mcp.json');
    expect(log.runs[0]?.results[0]?.partialFingerprints?.['primaryLocationLineHash']).toMatch(/^[0-9a-f]{16}:1$/);
  });

  it('rejects malformed SARIF logs including out-of-bounds ruleIndex/artifactIndex when arrays are absent or mismatched', () => {
    const broken = {
      version: '2.0.0',
      runs: [
        {
          tool: { driver: { name: 'x' } },
          artifacts: [{ location: { uri: 'other.ts', index: 0 } }],
          results: [
            {
              ruleId: 'R1',
              ruleIndex: 0,
              level: 'fatal',
              message: { text: 'bad' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts', index: 0 },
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
    expect(paths).toContain('/runs/0/results/0/locations/0/physicalLocation/artifactLocation/index');
    expect(paths).toContain('/runs/0/results/0/locations/0/physicalLocation/region/endLine');

    const missingArtifactsArray = {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'x', rules: [{ id: 'R1' }] } },
          results: [
            {
              ruleIndex: 0,
              message: { text: 'ruleIndex without ruleId is valid, but artifact index without artifacts is not' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'a.ts', index: 0 } } }],
            },
          ],
        },
      ],
    };
    const check2 = validateSarifLog(missingArtifactsArray);
    expect(check2.valid).toBe(false);
    expect(check2.errors.map((e) => e.instancePath)).toEqual([
      '/runs/0/results/0/locations/0/physicalLocation/artifactLocation/index',
    ]);
  });

  it('preserves automationDetails and deduplicates matrix findings when merging SARIF logs', () => {
    const makeLog = (extraLine: number) =>
      new SarifBuilder({ toolName: 'scanner', toolVersion: '1.0.0', automationId: 'matrix-linux/' })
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
    expect(merged.runs[0]?.automationDetails?.id).toBe('matrix-linux/');
    expect(merged.runs[0]?.results).toHaveLength(3);

    const annotations = sarifToGitHubAnnotations(merged);
    expect(annotations[0]).toBe(
      '::error file=src/a%2Cb%3Ac.ts,line=5,col=2,title=scanner (R100)::Line 1%0ALine 2 with 100%25 impact',
    );
  });
});

describe('ci-report-kit — JUnit XML dialects, conversion guards & symlinked CLI execution', () => {
  it('serializes, parses, merges, round-trips JUnit <-> SARIF (including bodyless failures), and rejects invalid failOnLevel', () => {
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
        {
          name: 'bodyless failure still gets partialFingerprint',
          classname: 'mcp.bodyless',
          failures: [{ message: 'Timed out' }],
        },
      ],
    });

    const xml = jb.toXml();
    const parsed = parseJUnit(xml);
    expect(parsed.tests).toBe(3);
    expect(parsed.failures).toBe(2);

    const merged = mergeJUnitReports([parsed, parsed], 'Combined CI');
    expect(merged.tests).toBe(6);
    expect(merged.failures).toBe(4);

    const sarif = junitToSarif(parsed, { toolName: 'vitest' });
    expect(validateSarifLog(sarif).valid).toBe(true);
    expect(sarif.runs[0]?.results).toHaveLength(2);
    expect(sarif.runs[0]?.results[1]?.partialFingerprints?.['primaryLocationLineHash']).toMatch(/^[0-9a-f]{16}:1$/);

    const backToJUnit = sarifToJUnit(sarif);
    expect(backToJUnit.failures).toBe(2);

    expect(() => sarifToJUnit(sarif, { failOnLevel: 'critical' as unknown as 'error' })).toThrow(RangeError);
  });


  it('merges, converts, and annotates valid ruleIndex-only SARIF results lacking ruleId without corrupting rules', () => {
    const ruleIndexOnlyLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'idx-only-tool', rules: [{ id: 'IDX001', shortDescription: { text: 'Rule 1' } }] } },
          results: [{ ruleIndex: 0, level: 'error' as const, message: { text: 'Triggered via ruleIndex only' } }],
        },
      ],
    };
    expect(validateSarifLog(ruleIndexOnlyLog).valid).toBe(true);
    const merged = mergeSarifLogs([ruleIndexOnlyLog]);
    expect(validateSarifLog(merged).valid).toBe(true);
    expect(merged.runs[0]?.tool.driver.rules).toHaveLength(1);
    expect(merged.runs[0]?.results[0]?.ruleId).toBe('IDX001');
    expect(merged.runs[0]?.results[0]?.ruleIndex).toBe(0);

    const junit = sarifToJUnit(ruleIndexOnlyLog, { failOnLevel: 'error' });
    expect(junit.failures).toBe(1);
    expect(junit.suites[0]?.testcases[0]?.name).toContain('IDX001');

    const ann = sarifToGitHubAnnotations(ruleIndexOnlyLog);
    expect(ann[0]).toContain('title=idx-only-tool (IDX001)');
  });

  it('accepts OASIS SARIF 2.1.0 index-only artifactLocation, offset-only regions, DOCTYPE XML comments, extensions merge, and strict sha256Hex', async () => {
    const indexAndOffsetLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: {
            driver: { name: 'offset-scanner', version: '1.0.0', rules: [{ id: 'OFF01' }] },
            extensions: [{ name: 'ext-pack', version: '2.0.0' }],
          },
          columnKind: 'unicodeCodePoints' as const,
          artifacts: [{ location: { uri: 'src/binary.wasm', index: 0 } }],
          results: [
            {
              ruleId: 'OFF01',
              message: { text: 'Offset match' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { index: 0 },
                    region: { byteOffset: 128, byteLength: 16 },
                  },
                },
              ],
            },
            {
              ruleId: 'OFF01',
              message: { text: 'Char offset match' },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'src/binary.wasm', index: 0 },
                    region: { charOffset: 10, charLength: 4 },
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    expect(validateSarifLog(indexAndOffsetLog).valid).toBe(true);
    const merged = mergeSarifLogs([indexAndOffsetLog]);
    expect(validateSarifLog(merged).valid).toBe(true);
    expect(merged.runs[0]?.tool.extensions).toEqual([{ name: 'ext-pack', version: '2.0.0' }]);
    expect(merged.runs[0]?.columnKind).toBe('unicodeCodePoints');
    expect(merged.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.artifactLocation.uri).toBe('src/binary.wasm');

    const badRegionLog = structuredClone(indexAndOffsetLog);
    badRegionLog.runs[0]!.results[0]!.locations![0]!.physicalLocation!.region = {} as never;
    expect(validateSarifLog(badRegionLog).valid).toBe(false);

    const doctypeWithCommentXml =
      '<!DOCTYPE testsuite [<!-- tricky > bracket --><!ENTITY foo "bar">]><testsuite name="s" tests="1" failures="0" errors="0" skipped="0"><testcase name="t1"/></testsuite>';
    const parsedSuites = parseJUnit(doctypeWithCommentXml);
    expect(parsedSuites.tests).toBe(1);
    expect(parsedSuites.suites[0]?.testcases[0]?.name).toBe('t1');

    const origCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    try {
      await expect(sha256Hex('test')).rejects.toThrow(/Web Crypto API/);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: origCrypto, configurable: true });
    }
  });

  it('executes CLI both in-process and via a node_modules/.bin-style symlink', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ci-report-kit-'));
    try {
      const sarifPath = join(dir, 'report.sarif');
      const junitPath = join(dir, 'report.xml');
      const log = new SarifBuilder({ toolName: 'cli-test' })
        .addFinding({ ruleId: 'CLI01', level: 'error', message: 'Boom', file: 'index.ts', startLine: 1 })
        .build();
      await writeFile(sarifPath, JSON.stringify(log), 'utf8');

      expect(await runCli(['validate', sarifPath])).toBe(0);
      expect(await runCli(['sarif-to-junit', sarifPath, '--fail-on', 'bogus'])).toBe(2);
      expect(await runCli(['sarif-to-junit', sarifPath, '--fail-on', ''])).toBe(2);
      expect(await runCli(['sarif-to-junit', sarifPath, '--fail-on=bogus'])).toBe(2);
      expect(await runCli(['sarif-to-junit', sarifPath, '--fail-on', '-foo'])).toBe(2);
      expect(await runCli(['sarif-to-junit', sarifPath, '--unknown-flag', '1'])).toBe(2);
      expect(await runCli(['sarif-to-junit', sarifPath, '-o', junitPath])).toBe(0);
      expect(await runCli(['validate', junitPath])).toBe(0);

      // Real symlinked bin test reproducing npx / node_modules/.bin invocation
      const symlinkBin = join(dir, 'ci-report-kit-bin');
      await symlink(resolve('dist/cli.js'), symlinkBin);
      const { stdout } = await execFileAsync(process.execPath, [symlinkBin, 'validate', sarifPath]);
      expect(stdout).toContain('Valid OASIS SARIF 2.1.0 log');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('handles artifacts without location, keeps distinct columnKind runs separate when merging, and skips PIs in DOCTYPE', () => {
    const noLocLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'scanner', version: '1.0.0' } },
          artifacts: [{} as any],
          results: [
            {
              ruleId: 'R1',
              message: { text: 'msg' },
              locations: [{ physicalLocation: { artifactLocation: { index: 0 } } }],
            },
          ],
        },
      ],
    };
    expect(validateSarifLog(noLocLog).valid).toBe(true);
    expect(() => mergeSarifLogs([noLocLog])).not.toThrow();

    const badArtLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'scanner', version: '1.0.0' } },
          artifacts: [{ location: { uri: '' } }],
          results: [],
        },
      ],
    };
    expect(validateSarifLog(badArtLog).valid).toBe(false);

    const logUcp = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'dup-tool', version: '1.0.0' } },
          columnKind: 'unicodeCodePoints' as const,
          results: [{ ruleId: 'R1', message: { text: 'ucp' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.ts' }, region: { startLine: 1, startColumn: 5 } } }] }],
        },
      ],
    };
    const logUtf16 = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'dup-tool', version: '1.0.0' } },
          columnKind: 'utf16CodeUnits' as const,
          results: [{ ruleId: 'R2', message: { text: 'utf16' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'b.ts' }, region: { startLine: 1, startColumn: 6 } } }] }],
        },
      ],
    };
    const mergedCols = mergeSarifLogs([logUcp, logUtf16]);
    expect(mergedCols.runs).toHaveLength(2);
    expect(mergedCols.runs.map((r) => r.columnKind).sort()).toEqual(['unicodeCodePoints', 'utf16CodeUnits']);

    const parsed = parseJUnit('<!DOCTYPE testsuite [<?target > data?>]><testsuite name="s" tests="1" failures="0" errors="0" skipped="0"><testcase name="t"/></testsuite>');
    expect(parsed.suites[0]?.tests).toBe(1);
  });

  it('guards location-less physicalLocation, inherits rule.defaultConfiguration.level, preserves Windows drive stack paths, and validates message.id / SemVer', () => {
    const ruleDefaultErrorLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: {
            driver: {
              name: 'codeql-style',
              rules: [{ id: 'ERR_DEFAULT', defaultConfiguration: { level: 'error' as const } }],
            },
          },
          results: [
            {
              ruleId: 'ERR_DEFAULT',
              message: { text: 'Rule-level error without result.level' },
              locations: [{ physicalLocation: { address: { absoluteAddress: 4096 } } as any }],
            },
          ],
        },
      ],
    };
    expect(validateSarifLog(ruleDefaultErrorLog).valid).toBe(true);
    const merged = mergeSarifLogs([ruleDefaultErrorLog]);
    expect(merged.runs[0]?.results).toHaveLength(1);

    const junit = sarifToJUnit(ruleDefaultErrorLog, { failOnLevel: 'error' });
    expect(junit.failures).toBe(1);

    const annotations = sarifToGitHubAnnotations(ruleDefaultErrorLog);
    expect(annotations[0]).toMatch(/^::error /);

    // Windows stack trace drive letter stripping against workspaceRoot
    const winReport = new JUnitBuilder('Windows Vitest')
      .addSuite({
        name: 'win',
        testcases: [
          {
            name: 'fails on windows runner',
            classname: 'win.app',
            failures: [
              {
                message: 'Boom',
                details: 'Error: Boom\n    at Object.<anonymous> (C:\\Users\\dev\\repo\\src\\app.ts:42:7)',
              },
            ],
          },
        ],
      })
      .build();
    const winSarif = junitToSarif(winReport, { workspaceRoot: 'C:\\Users\\dev\\repo' });
    const phys = winSarif.runs[0]?.results[0]?.locations?.[0]?.physicalLocation;
    expect(phys?.artifactLocation.uri).toBe('src/app.ts');
    expect(phys?.region?.startLine).toBe(42);
    expect(phys?.region?.startColumn).toBe(7);

    // Non-SemVer toolVersion omits driver.semanticVersion; SemVer emits it
    const nonSemver = new SarifBuilder({ toolName: 'custom', toolVersion: 'build-20261230' }).build();
    expect(nonSemver.runs[0]?.tool.driver.version).toBe('build-20261230');
    expect(nonSemver.runs[0]?.tool.driver.semanticVersion).toBeUndefined();

    // OASIS SARIF 2.1.0 §3.11.8 message.id-only result
    const msgIdLog = {
      version: '2.1.0' as const,
      runs: [
        {
          tool: { driver: { name: 'msg-id-tool', rules: [{ id: 'M1' }] } },
          results: [{ ruleId: 'M1', message: { id: 'default' } as any }],
        },
      ],
    };
    expect(validateSarifLog(msgIdLog).valid).toBe(true);
  });
});

describe('ci-report-kit v0.1.3 hardening: region clamping, CLI --json, and exit code 2', () => {
  it('clamps endColumn >= startColumn when endLine is omitted and ignores NaN coordinates', () => {
    const log = new SarifBuilder({ toolName: 'demo' })
      .addFinding({
        ruleId: 'R1',
        message: 'Single-line region',
        file: 'src/a.ts',
        startLine: 5,
        startColumn: 12,
        endColumn: 4,
      })
      .addFinding({
        ruleId: 'R2',
        message: 'NaN coordinates',
        file: 'src/b.ts',
        startLine: Number.NaN,
        startColumn: Number.POSITIVE_INFINITY,
      })
      .build();
    const res = validateSarifLog(log);
    expect(res.valid).toBe(true);
    expect(log.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.region?.endColumn).toBe(12);
    expect(log.runs[0]?.results[1]?.locations?.[0]?.physicalLocation?.region).toBeUndefined();
  });

  it('returns exit code 2 on unknown CLI command or bad flag', async () => {
    expect(await runCli(['nope'])).toBe(2);
    expect(await runCli(['validate', '--unknown'])).toBe(2);
  });
});

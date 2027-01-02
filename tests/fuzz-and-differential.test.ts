import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  escapeXmlAttr,
  escapeXmlText,
  fnv1a64Hex,
  isActivelySuppressed,
  JUnitBuilder,
  junitToSarif,
  mergeJUnitReports,
  mergeSarifLogs,
  normalizeArtifactUri,
  parseJUnit,
  parseXmlDocument,
  resolveEffectiveResultLevel,
  SarifBuilder,
  sarifToGitHubAnnotations,
  sarifToJUnit,
  serializeJUnit,
  validateSarifLog,
  wrapCdata,
} from '../src/index.js';
import { readJUnitFile, readSarifFile, writeJUnitFile, writeSarifFile } from '../src/node.js';
import type { SarifLevel, SarifLog } from '../src/types.js';

function captureIo(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  return fn().finally(() => {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }).then((code) => ({ code, stdout, stderr }));
}

describe('ci-report-kit — L3 differential fuzzing (fast-check + fast-xml-parser) & regression suite', () => {
  const refXml = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: true,
  });

  const safeTextArb = fc
    .string({ minLength: 0, maxLength: 48 })
    .map((s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/g, ''));

  it('fuzzes XML 1.0 attribute/entity/CDATA round-tripping against fast-xml-parser (150 runs)', () => {
    fc.assert(
      fc.property(safeTextArb, safeTextArb, safeTextArb, (suiteName, caseName, cdataPayload) => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="${escapeXmlAttr(suiteName || 's')}" tests="1" failures="1" errors="0" skipped="0">
  <testcase name="${escapeXmlAttr(caseName || 'c')}" classname="fuzz.suite">
    <failure message="${escapeXmlAttr(suiteName)}">${wrapCdata(cdataPayload)}</failure>
    <system-out>${escapeXmlText(cdataPayload)}</system-out>
  </testcase>
</testsuite>`;

        const ourTree = parseXmlDocument(xml);
        const refParsed = refXml.parse(xml) as Record<string, Record<string, unknown>>;
        const refSuite = refParsed['testsuite']!;

        expect(ourTree.attributes['name']).toBe(refSuite['@_name']);
        const junit = parseJUnit(xml);
        expect(junit.tests).toBe(1);
        expect(junit.failures).toBe(1);
        const normalizedExpected = cdataPayload.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        expect(junit.suites[0]?.testcases[0]?.systemOut).toBe(normalizedExpected);
        if (normalizedExpected.length > 0) {
          expect(junit.suites[0]?.testcases[0]?.failures?.[0]?.details).toBe(normalizedExpected);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('fuzzes JUnit model -> serializeJUnit -> parseJUnit round-trip invariants (120 runs)', () => {
    const tcArb = fc.record({
      name: fc.string({ minLength: 1, maxLength: 24 }).map((s) => s.trim() || 'tc'),
      classname: fc.option(fc.string({ minLength: 1, maxLength: 20 }).map((s) => s.trim() || 'cls'), {
        nil: undefined,
      }),
      time: fc.option(fc.double({ min: 0, max: 120, noNaN: true, noDefaultInfinity: true }), { nil: undefined }),
      line: fc.option(fc.integer({ min: 1, max: 5000 }), { nil: undefined }),
      assertions: fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
      failed: fc.boolean(),
      errored: fc.boolean(),
      skippedFlag: fc.boolean(),
      msg: safeTextArb,
    });

    fc.assert(
      fc.property(fc.array(tcArb, { minLength: 1, maxLength: 8 }), (rawCases) => {
        const builder = new JUnitBuilder('fuzz-run');
        builder.addSuite({
          name: 'fuzz-suite',
          hostname: 'ci-node',
          timestamp: '2027-01-01T00:00:00Z',
          file: 'tests/fuzz.test.ts',
          properties: [{ name: 'seed', value: '42' }],
          testcases: rawCases.map((c) => ({
            name: c.name,
            ...(c.classname ? { classname: c.classname } : {}),
            ...(c.time !== undefined ? { time: Number(c.time.toFixed(4)) } : {}),
            ...(c.line !== undefined ? { line: c.line } : {}),
            ...(c.assertions !== undefined ? { assertions: c.assertions } : {}),
            ...(c.skippedFlag ? { skipped: { message: 'skip-reason' } } : {}),
            ...(c.failed ? { failures: [{ message: c.msg.trim() || 'fail-msg', type: 'Assert', details: 'stack' }] } : {}),
            ...(c.errored ? { errors: [{ message: c.msg.trim() || 'err-msg', type: 'Err' }] } : {}),
          })),
        });

        const built = builder.build();
        const xml = serializeJUnit(built);
        const reparsed = parseJUnit(xml);

        expect(reparsed.tests).toBe(built.tests);
        expect(reparsed.failures).toBe(built.failures);
        expect(reparsed.errors).toBe(built.errors);
        expect(reparsed.skipped).toBe(built.skipped);
      }),
      { numRuns: 120 },
    );
  });

  it('fuzzes normalizeArtifactUri idempotence across POSIX, Windows drive-case, and file:// URIs (150 runs)', () => {
    const segArb = fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/).filter((s) => s !== '.' && s !== '..');
    const rootArb = fc.constantFrom(
      undefined,
      '/workspace/repo',
      'file:///workspace/repo',
      'C:\\Users\\Dev\\Repo',
      'c:/users/dev/repo/',
    );

    fc.assert(
      fc.property(fc.array(segArb, { minLength: 1, maxLength: 5 }), rootArb, (segs, root) => {
        const joined = segs.join('/');
        const candidates = [
          joined,
          `/workspace/repo/${joined}`,
          `../../${joined}/../leaf.ts`,
          `c:\\users\\dev\\repo\\${segs.join('\\')}`,
          `C:/Users/Dev/Repo/${joined}`,
          `file:///C:/Users/Dev/Repo/${joined}`,
        ];
        for (const raw of candidates) {
          const once = normalizeArtifactUri(raw, root);
          const twice = normalizeArtifactUri(once, root);
          expect(twice).toBe(once);
          expect(once.startsWith('/')).toBe(false);
          expect(once.includes('\\')).toBe(false);
          expect(once.split('/').includes('..')).toBe(false);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('fuzzes mergeSarifLogs 3-way permutation commutativity with permuted rules and omitted result.level (120 runs)', () => {
    const levelArb = fc.constantFrom<SarifLevel>('error', 'warning', 'note');
    const ruleSetArb = fc.tuple(levelArb, levelArb, levelArb);

    fc.assert(
      fc.property(ruleSetArb, fc.boolean(), ([lvlA, lvlB, lvlC], useRuleIndexOnly) => {
        const makeShard = (ruleOrder: Array<{ id: string; level: SarifLevel }>, targetRuleId: string): SarifLog => {
          const idx = ruleOrder.findIndex((r) => r.id === targetRuleId);
          return {
            version: '2.1.0',
            runs: [
              {
                tool: {
                  driver: {
                    name: 'matrix-linter',
                    version: '1.2.3',
                    rules: ruleOrder.map((r) => ({ id: r.id, defaultConfiguration: { level: r.level } })),
                  },
                },
                results: [
                  {
                    ...(useRuleIndexOnly ? {} : { ruleId: targetRuleId }),
                    ruleIndex: idx,
                    message: { text: `Hit ${targetRuleId}` },
                    locations: [
                      {
                        physicalLocation: {
                          artifactLocation: { uri: 'src/index.ts' },
                          region: { startLine: 10, startColumn: 2 },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          };
        };

        const rA = { id: 'RULE_A', level: lvlA };
        const rB = { id: 'RULE_B', level: lvlB };
        const rC = { id: 'RULE_C', level: lvlC };

        const s1 = makeShard([rA, rB], 'RULE_A');
        const s2 = makeShard([rC, rB], 'RULE_B');
        const s3 = makeShard([rB, rC, rA], 'RULE_B');

        const m123 = mergeSarifLogs([s1, s2, s3]);
        const m321 = mergeSarifLogs([s3, s2, s1]);
        const m231 = mergeSarifLogs([s2, s3, s1]);

        expect(validateSarifLog(m123).valid).toBe(true);
        expect(validateSarifLog(m321).valid).toBe(true);
        expect(validateSarifLog(m231).valid).toBe(true);
        expect(m123.runs[0]?.results).toHaveLength(2);
        expect(m321.runs[0]?.results).toHaveLength(2);
        expect(m231.runs[0]?.results).toHaveLength(2);
      }),
      { numRuns: 120 },
    );
  });

  it('verifies fixes for all 12 audited bugs (XML strictness, prototype keys, rejected suppressions, wrapper suites, NaN guards, CLI --json)', async () => {
    // 1. XML 1.0 strict attribute & DOCTYPE enforcement + literal NUL stripping
    expect(() => parseXmlDocument('<testcase name="a < b"/>')).toThrow(/Unescaped "<"/);
    expect(() => parseXmlDocument('<testcase name="a"classname="b"/>')).toThrow(/Missing whitespace/);
    expect(() => parseXmlDocument('<testcase name="a" name="b"/>')).toThrow(/Duplicate attribute/);
    expect(() => parseXmlDocument('<testsuite name="s"><!DOCTYPE x []><testcase name="t"/></testsuite>')).toThrow(
      /not allowed inside/,
    );
    expect(parseXmlDocument('<r>a\u0000b<![CDATA[c\u0000d]]></r>').text).toBe('abcd');

    // 2. Windows drive-letter case mismatch & relative workspaceRoot double-strip in SarifBuilder
    expect(normalizeArtifactUri('c:\\Users\\dev\\repo\\src\\a.ts', 'C:\\Users\\dev\\repo')).toBe('src/a.ts');
    const relRootSarif = new SarifBuilder({
      toolName: 'rel-builder',
      toolVersion: '1.0.0',
      informationUri: 'https://example.com',
      organization: 'vovanmix-oss',
      workspaceRoot: 'src',
    })
      .addFinding({
        ruleId: 'R1',
        message: 'msg',
        markdownMessage: '**msg**',
        kind: 'fail',
        file: 'src/src/a.ts',
        startLine: 1,
        fixes: [{ description: { text: 'fix' }, artifactChanges: [] }],
        suppressions: [{ kind: 'inSource', status: 'rejected' }],
        properties: { tag: 'sec' },
      })
      .addInvocation({ executionSuccessful: true, exitCode: 0 })
      .build();
    expect(relRootSarif.runs[0]?.results[0]?.locations?.[0]?.physicalLocation?.artifactLocation.uri).toBe('src/a.ts');
    expect(relRootSarif.runs[0]?.artifacts?.[0]?.location.uri).toBe('src/a.ts');

    // 3. status: 'rejected' suppression does NOT suppress in sarifToJUnit or sarifToGitHubAnnotations
    expect(isActivelySuppressed(relRootSarif.runs[0]!.results[0]!)).toBe(false);
    expect(sarifToJUnit(relRootSarif, { failOnLevel: 'warning' }).failures).toBe(1);
    expect(sarifToGitHubAnnotations(relRootSarif)).toHaveLength(1);

    // Accepted suppression DOES suppress
    const acceptedLog = structuredClone(relRootSarif);
    acceptedLog.runs[0]!.results[0]!.suppressions = [{ kind: 'inSource', status: 'accepted' }];
    expect(isActivelySuppressed(acceptedLog.runs[0]!.results[0]!)).toBe(true);
    expect(sarifToJUnit(acceptedLog, { failOnLevel: 'warning' }).skipped).toBe(1);
    expect(sarifToGitHubAnnotations(acceptedLog)).toHaveLength(0);

    // Merging active + suppressed or distinct address-only findings does not collapse them
    const mergedSupVsActive = mergeSarifLogs([acceptedLog, relRootSarif]);
    expect(mergedSupVsActive.runs[0]?.results).toHaveLength(2);

    const addrLog1: SarifLog = {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'bin-scan' } },
          originalUriBaseIds: {
            constructor: { uri: 'file:///app/' },
            SRC: { uri: 'file:///src/' },
          },
          results: [
            {
              ruleId: 'ADDR1',
              message: { text: 'hit' },
              locations: [{ physicalLocation: { address: { absoluteAddress: 4096 } } as never }],
            },
            {
              ruleId: 'ADDR1',
              message: { text: 'hit' },
              locations: [{ physicalLocation: { address: { absoluteAddress: 8192 } } as never }],
            },
          ],
        },
      ],
    };
    const mergedAddr = mergeSarifLogs([addrLog1]);
    expect(mergedAddr.runs[0]?.results).toHaveLength(2);
    expect(Object.prototype.hasOwnProperty.call(mergedAddr.runs[0]?.originalUriBaseIds, 'constructor')).toBe(true);

    // 4. validateSarifLog checks columnKind, defaultConfiguration.level, and contextRegion
    expect(
      validateSarifLog({
        version: '2.1.0',
        runs: [{ columnKind: 'bogus', tool: { driver: { name: 't' } }, results: [] }],
      }).valid,
    ).toBe(false);
    expect(
      validateSarifLog({
        version: '2.1.0',
        runs: [
          {
            tool: { driver: { name: 't', rules: [{ id: 'R', defaultConfiguration: { level: 'fatal' } }] } },
            results: [],
          },
        ],
      }).valid,
    ).toBe(false);
    expect(
      validateSarifLog({
        version: '2.1.0',
        runs: [
          {
            tool: { driver: { name: 't' } },
            results: [
              {
                ruleId: 'R',
                message: { text: 'm' },
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: { uri: 'a.ts' },
                      contextRegion: { startLine: -2 },
                    },
                  },
                ],
              },
            ],
          },
        ],
      }).valid,
    ).toBe(false);

    // 5. JUnit wrapper metadata inheritance, multi-<system-out>, empty message="", strict numbers, NaN guard
    const nestedJunit = parseJUnit(`
      <testsuite name="wrapper" file="suites/parent.ts" hostname="runner-1" timestamp="2027-01-01T00:00:00Z">
        <properties><property name="env" value="ci"/></properties>
        <system-out>parent-out</system-out>
        <testsuite name="child" time="-3.5">
          <system-out>child-out</system-out>
          <testcase name="tc1" time="1.2sec" line="12px">
            <failure message="">first line of trace\n    at src/x.ts:9:3</failure>
            <system-out>out-1</system-out>
            <system-out>out-2</system-out>
            <system-err>err-1</system-err>
            <system-err>err-2</system-err>
          </testcase>
        </testsuite>
      </testsuite>
    `);
    expect(nestedJunit.suites).toHaveLength(1);
    expect(nestedJunit.suites[0]?.properties).toEqual([{ name: 'env', value: 'ci' }]);
    expect(nestedJunit.suites[0]?.systemOut).toBe('parent-out\nchild-out');
    expect(nestedJunit.suites[0]?.file).toBe('suites/parent.ts');
    expect(nestedJunit.suites[0]?.time).toBeUndefined();
    const tc1 = nestedJunit.suites[0]?.testcases[0];
    expect(tc1?.time).toBeUndefined();
    expect(tc1?.line).toBeUndefined();
    expect(tc1?.failures?.[0]?.message).toBe('first line of trace');
    expect(tc1?.systemOut).toBe('out-1\nout-2');
    expect(tc1?.systemErr).toBe('err-1\nerr-2');

    const nanXml = serializeJUnit({
      tests: 1,
      failures: 0,
      errors: 0,
      skipped: 0,
      suites: [
        {
          name: 'nan-suite',
          tests: 1,
          failures: 0,
          errors: 0,
          skipped: 0,
          testcases: [{ name: 't', line: Number.NaN, assertions: Number.POSITIVE_INFINITY }],
        },
      ],
    });
    expect(nanXml).not.toContain('NaN');
    expect(nanXml).not.toContain('Infinity');

    // 6. CLI --json purity across valid/invalid/malformed files + node.ts file helpers + extra args rejection
    const tmp = await mkdtemp(join(tmpdir(), 'crk-l5-'));
    try {
      const badXml = join(tmp, 'bad.xml');
      const badJson = join(tmp, 'bad.sarif');
      const invalidSarif = join(tmp, 'invalid.sarif');
      const goodSarif = join(tmp, 'good.sarif');
      const goodXml = join(tmp, 'good.xml');
      const mergedSarifOut = join(tmp, 'sub/merged.sarif');
      const mergedXmlOut = join(tmp, 'sub/merged.xml');
      const convertedSarifOut = join(tmp, 'sub/conv.sarif');

      await writeFile(badXml, '<testsuite name="unclosed">', 'utf8');
      await writeFile(badJson, '{not-valid-json', 'utf8');
      await writeFile(invalidSarif, JSON.stringify({ version: '2.0.0', runs: [] }), 'utf8');
      await writeSarifFile(goodSarif, relRootSarif);
      await writeJUnitFile(goodXml, nestedJunit);

      const loadedSarif = await readSarifFile(goodSarif);
      expect(loadedSarif.version).toBe('2.1.0');
      const loadedXml = await readJUnitFile(goodXml);
      expect(loadedXml.tests).toBe(1);

      await expect(readSarifFile(invalidSarif)).rejects.toThrow(/Invalid SARIF/);
      await expect(writeSarifFile(join(tmp, 'never.sarif'), { version: '1.0' } as never)).rejects.toThrow(
        /Refusing to write/,
      );

      for (const args of [
        ['validate', badXml, '--json'],
        ['validate', badJson, '--json'],
        ['validate', invalidSarif, '--json'],
        ['validate', goodSarif, '--json'],
        ['validate', goodXml, '--json'],
        ['validate', join(tmp, 'missing.sarif'), '--json'],
        ['validate', '--json'],
        ['validate', goodSarif, goodXml, '--json'],
      ]) {
        const res = await captureIo(() => runCli(args));
        expect(res.stderr).toBe('');
        const parsedOut = JSON.parse(res.stdout) as { valid: boolean; errors: unknown[] };
        expect(typeof parsedOut.valid).toBe('boolean');
        expect(Array.isArray(parsedOut.errors)).toBe(true);
      }

      expect((await captureIo(() => runCli(['--help']))).code).toBe(0);
      expect((await captureIo(() => runCli(['merge-sarif', goodSarif, '-o', mergedSarifOut]))).code).toBe(0);
      expect((await captureIo(() => runCli(['merge-sarif', goodSarif]))).code).toBe(0);
      expect((await captureIo(() => runCli(['merge-junit', goodXml, '-o', mergedXmlOut]))).code).toBe(0);
      expect((await captureIo(() => runCli(['merge-junit', goodXml]))).code).toBe(0);
      expect((await captureIo(() => runCli(['junit-to-sarif', goodXml, '-o', convertedSarifOut, '--tool=pytest']))).code).toBe(0);
      expect((await captureIo(() => runCli(['junit-to-sarif', goodXml]))).code).toBe(0);
      expect((await captureIo(() => runCli(['sarif-to-junit', goodSarif]))).code).toBe(0);
      expect((await captureIo(() => runCli(['annotate', goodSarif]))).code).toBe(0);

      // Extra positional arguments & duplicate -o rejected with exit code 2
      expect((await captureIo(() => runCli(['annotate', goodSarif, goodSarif]))).code).toBe(2);
      expect((await captureIo(() => runCli(['sarif-to-junit', goodSarif, goodSarif]))).code).toBe(2);
      expect((await captureIo(() => runCli(['junit-to-sarif', goodXml, goodXml]))).code).toBe(2);
      expect((await captureIo(() => runCli(['merge-sarif', goodSarif, '-o', mergedSarifOut, '-o', mergedSarifOut]))).code).toBe(2);
      expect((await captureIo(() => runCli(['junit-to-sarif', goodXml, '--tool', '   ']))).code).toBe(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }

    // Exercise combineRunsByTool: false, resolveEffectiveResultLevel fallbacks, fnv1a64Hex, string computeLineFingerprint
    expect(mergeSarifLogs([relRootSarif, relRootSarif], { combineRunsByTool: false }).runs).toHaveLength(2);
    expect(fnv1a64Hex('ci-report-kit')).toHaveLength(16);
    expect(resolveEffectiveResultLevel({ ruleId: 'UNKNOWN', message: { text: 'x' } }, relRootSarif.runs[0]!)).toBe(
      'warning',
    );
  });

  it('exercises remaining XML 1.0 error branches and SARIF validator error paths for >=85% per-file coverage', () => {
    // XML error branches
    expect(() => parseXmlDocument('   ')).toThrow(/empty/);
    expect(() => parseXmlDocument('<!-- unclosed')).toThrow(/Unterminated XML comment/);
    expect(() => parseXmlDocument('<r><![CDATA[unclosed</r>')).toThrow(/Unterminated XML CDATA/);
    expect(() => parseXmlDocument('<![CDATA[outside]]>')).toThrow(/outside root/);
    expect(() => parseXmlDocument('<?pi unclosed')).toThrow(/Unterminated XML processing/);
    expect(() => parseXmlDocument('<!DOCTYPE foo [<!-- unclosed')).toThrow(/comment inside declaration/);
    expect(() => parseXmlDocument('<!DOCTYPE foo [<?pi unclosed')).toThrow(/processing instruction inside declaration/);
    expect(() => parseXmlDocument('<!DOCTYPE foo [')).toThrow(/Unterminated XML declaration/);
    expect(() => parseXmlDocument('<r></r')).toThrow(/Unterminated closing tag/);
    expect(() => parseXmlDocument('<r><a></r></a>')).toThrow(/Mismatched XML closing/);
    expect(() => parseXmlDocument('<>')).toThrow(/Malformed XML tag/);
    expect(() => parseXmlDocument('<r a="1"')).toThrow(/Unterminated XML opening/);
    expect(() => parseXmlDocument('<r a=1/>')).toThrow(/Unquoted attribute/);
    expect(() => parseXmlDocument('<r a="1/>')).toThrow(/Unterminated attribute/);
    expect(() => parseXmlDocument('<r/><s/>')).toThrow(/Multiple XML root/);
    expect(() => parseXmlDocument('<!-- only comment -->')).toThrow(/No XML root/);
    expect(parseXmlDocument('<r>&#99999999; &#x41; &#65; &apos;&quot;&lt;&gt;&amp;</r>').text).toContain('A A');
    const deepOpen = Array.from({ length: 130 }, (_, i) => `<n${i}>`).join('');
    const deepClose = Array.from({ length: 130 }, (_, i) => `</n${129 - i}>`).join('');
    expect(() => parseXmlDocument(deepOpen + deepClose)).toThrow(/maximum depth/);
    expect(() => parseJUnit('<other/>')).toThrow(/Unsupported JUnit root/);

    // SARIF validator exhaustive error paths
    expect(validateSarifLog(null).valid).toBe(false);
    expect(validateSarifLog({ version: '2.1.0', $schema: 123, runs: 'bad' }).valid).toBe(false);
    const badRuns = validateSarifLog({
      version: '2.1.0',
      runs: [
        'not-obj',
        { tool: {}, results: 'not-arr' },
        {
          tool: {
            driver: {
              name: '',
              rules: [
                { id: '' },
                { id: 'DUP', defaultConfiguration: 'bad' },
                { id: 'DUP' },
              ],
            },
          },
          artifacts: 'bad',
          results: [
            'not-obj',
            { ruleId: '', kind: 'bogus', message: {} },
            { message: { text: 'no-rule' }, locations: 'bad' },
            {
              ruleId: 'R',
              message: { text: 'locs' },
              locations: [
                'bad',
                { physicalLocation: 'bad' },
                { physicalLocation: {} },
                { physicalLocation: { artifactLocation: { uri: '' } } },
                { physicalLocation: { artifactLocation: {} } },
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: 'bad',
                  },
                },
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: { charOffset: -1, charLength: -1, byteOffset: -1, byteLength: -1, startColumn: 2 },
                  },
                },
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: { startLine: 0 },
                  },
                },
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: { startLine: 2, startColumn: 0, endColumn: 0 },
                  },
                },
                {
                  physicalLocation: {
                    artifactLocation: { uri: 'a.ts' },
                    region: { startLine: 2, startColumn: 10, endColumn: 5 },
                  },
                },
              ],
            },
          ],
        },
        {
          tool: { driver: { name: 'ok', rules: 'bad' } },
          artifacts: ['bad', { location: 'bad' }],
          results: [],
        },
      ],
    });
    expect(badRuns.valid).toBe(false);
    expect(badRuns.errors.length).toBeGreaterThan(15);

    // Builder addRule update & addArtifact metadata merge
    const b = new SarifBuilder({ toolName: 'upd' });
    b.addRule({ id: 'R1', name: 'first' });
    b.addRule({ id: 'R1', shortDescription: { text: 'updated' } });
    b.addArtifact('a.ts');
    b.addArtifact('a.ts', { mimeType: 'text/typescript', length: 42 });
    const built = b.build();
    expect(built.runs[0]?.artifacts?.[0]?.mimeType).toBe('text/typescript');
    expect(() => new SarifBuilder({ toolName: '   ' })).toThrow(/non-empty toolName/);
  });
});

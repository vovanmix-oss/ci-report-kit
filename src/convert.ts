import { JUnitBuilder } from './junit.js';
import { resolveEffectiveResultLevel, SarifBuilder } from './sarif.js';
import type { JUnitTestCase, JUnitTestSuites, SarifLevel, SarifLog } from './types.js';

export interface SarifToJUnitOptions {
  failOnLevel?: 'error' | 'warning' | 'note';
  includePassingRules?: boolean;
}

const LEVEL_RANK: Record<SarifLevel, number> = {
  error: 3,
  warning: 2,
  note: 1,
  none: 0,
};

const VALID_FAIL_ON_LEVELS = new Set(['error', 'warning', 'note']);

/**
 * Converts an OASIS SARIF 2.1.0 log into a spec-compliant JUnit XML report model
 * so CI dashboards without native SARIF viewers surface static analysis failures.
 */
export function sarifToJUnit(log: SarifLog, options?: SarifToJUnitOptions): JUnitTestSuites {
  const failOn = options?.failOnLevel ?? 'warning';
  if (!VALID_FAIL_ON_LEVELS.has(failOn)) {
    throw new RangeError(`Invalid failOnLevel "${String(failOn)}"; expected "error", "warning", or "note"`);
  }
  const thresholdRank = LEVEL_RANK[failOn];
  const includePassing = options?.includePassingRules ?? true;
  const builder = new JUnitBuilder('SARIF Static Analysis');

  for (const run of log.runs) {
    const toolName = run.tool.driver.name;
    const rulesById = new Map((run.tool.driver.rules ?? []).map((r) => [r.id, r]));
    const cases: JUnitTestCase[] = [];
    const triggeredRules = new Set<string>();

    for (const res of run.results) {
      const effectiveRuleId =
        res.ruleId ??
        (res.ruleIndex !== undefined ? run.tool.driver.rules?.[res.ruleIndex]?.id : undefined) ??
        'unknown-rule';
      triggeredRules.add(effectiveRuleId);
      const loc = res.locations?.[0]?.physicalLocation;
      const uri = loc?.artifactLocation?.uri;
      const line = loc?.region?.startLine;
      const col = loc?.region?.startColumn;
      const locLabel = uri ? `${uri}${line ? `:${line}` : ''}${col ? `:${col}` : ''}` : 'global';
      const level: SarifLevel = resolveEffectiveResultLevel(res, run, rulesById);
      const isSuppressed = Boolean(res.suppressions && res.suppressions.length > 0);

      if (isSuppressed) {
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...(uri ? { file: uri } : {}),
          ...(line !== undefined ? { line } : {}),
          skipped: { message: 'Suppressed finding' },
        });
        continue;
      }

      const shouldFail = LEVEL_RANK[level] >= thresholdRank && res.kind !== 'pass' && res.kind !== 'notApplicable';
      if (shouldFail) {
        const detailsLines = [
          `Rule: ${effectiveRuleId}`,
          `Severity: ${level}`,
          `Location: ${locLabel}`,
          `Message: ${res.message?.text ?? (res.message as { id?: string } | undefined)?.id ?? ''}`,
        ];
        if (loc?.region?.snippet?.text) {
          detailsLines.push(`Snippet: ${loc.region.snippet.text}`);
        }
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...(uri ? { file: uri } : {}),
          ...(line !== undefined ? { line } : {}),
          failures: [
            {
              message: res.message?.text ?? (res.message as { id?: string } | undefined)?.id ?? '',
              type: `${level}:${effectiveRuleId}`,
              details: detailsLines.join('\n'),
            },
          ],
        });
      } else {
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...(uri ? { file: uri } : {}),
          ...(line !== undefined ? { line } : {}),
        });
      }
    }

    if (includePassing) {
      for (const rule of run.tool.driver.rules ?? []) {
        if (!triggeredRules.has(rule.id)) {
          cases.push({
            name: `[${rule.id}] 0 findings`,
            classname: `${toolName}.${rule.id}`,
          });
        }
      }
    }

    builder.addSuite({
      name: toolName,
      testcases: cases,
    });
  }

  return builder.build();
}

const STACK_LOCATION_RE = /(?:at\s+.*?\(|@|(?<![A-Za-z0-9_./\\:-]))((?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/;

/**
 * Converts a JUnit test report into a valid OASIS SARIF 2.1.0 log, extracting
 * file, line, and column coordinates from `<testcase>` attributes or failure stack traces.
 */
export function junitToSarif(
  report: JUnitTestSuites,
  options?: { toolName?: string; toolVersion?: string; workspaceRoot?: string },
): SarifLog {
  const builder = new SarifBuilder({
    toolName: options?.toolName ?? report.name ?? 'junit-test-runner',
    toolVersion: options?.toolVersion,
    workspaceRoot: options?.workspaceRoot,
  });

  for (const suite of report.suites) {
    for (const tc of suite.testcases) {
      const ruleId = sanitizeRuleId(tc.classname ? `${tc.classname}.${tc.name}` : `${suite.name}.${tc.name}`);
      const allIssues = [
        ...(tc.failures ?? []).map((f) => ({ kind: 'failure' as const, item: f })),
        ...(tc.errors ?? []).map((e) => ({ kind: 'error' as const, item: e })),
      ];

      if (allIssues.length === 0) continue;

      builder.addRule({
        id: ruleId,
        name: tc.name,
        shortDescription: { text: `Test case: ${tc.name}` },
      });

      for (const { item } of allIssues) {
        let file = tc.file ?? suite.file;
        let startLine = tc.line;
        let startColumn: number | undefined;

        if ((!file || startLine === undefined) && item.details) {
          const match = STACK_LOCATION_RE.exec(item.details);
          if (match) {
            file = file ?? match[1];
            startLine = startLine ?? Number.parseInt(match[2]!, 10);
            if (match[3]) {
              startColumn = Number.parseInt(match[3], 10);
            }
          }
        }

        const message = item.message || `Test failed: ${tc.name}`;
        builder.addFinding({
          ruleId,
          level: 'error',
          message,
          ...(file ? { file } : {}),
          ...(startLine !== undefined ? { startLine } : {}),
          ...(startColumn !== undefined ? { startColumn } : {}),
          lineContentForFingerprint: `${ruleId}:${message}`,
        });
      }
    }
  }

  return builder.build();
}

function sanitizeRuleId(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9_.:/-]/g, '')
    .slice(0, 160) || 'junit.failure';
}

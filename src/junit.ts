import type {
  JUnitFailure,
  JUnitProperty,
  JUnitTestCase,
  JUnitTestSuite,
  JUnitTestSuites,
} from './types.js';
import { escapeXmlAttr, escapeXmlText, parseXmlDocument, type XmlNode } from './xml.js';

function localTag(tag: string): string {
  const idx = tag.indexOf(':');
  return idx === -1 ? tag : tag.slice(idx + 1);
}

export class JUnitBuilder {
  private readonly name?: string;
  private readonly suites: JUnitTestSuite[] = [];

  constructor(name?: string) {
    this.name = name;
  }

  addSuite(input: {
    name: string;
    timestamp?: string;
    hostname?: string;
    file?: string;
    properties?: JUnitProperty[];
    testcases: JUnitTestCase[];
    systemOut?: string;
    systemErr?: string;
    time?: number;
  }): this {
    let failures = 0;
    let errors = 0;
    let skipped = 0;
    let computedTime = 0;

    for (const tc of input.testcases) {
      if (tc.failures && tc.failures.length > 0) failures++;
      if (tc.errors && tc.errors.length > 0) errors++;
      if (tc.skipped) skipped++;
      if (typeof tc.time === 'number' && Number.isFinite(tc.time) && tc.time >= 0) {
        computedTime += tc.time;
      }
    }

    this.suites.push({
      name: input.name,
      tests: input.testcases.length,
      failures,
      errors,
      skipped,
      time:
        input.time !== undefined && Number.isFinite(input.time) && input.time >= 0
          ? input.time
          : Number(computedTime.toFixed(6)),
      ...(input.timestamp ? { timestamp: input.timestamp } : {}),
      ...(input.hostname ? { hostname: input.hostname } : {}),
      ...(input.file ? { file: input.file } : {}),
      ...(input.properties ? { properties: input.properties } : {}),
      testcases: input.testcases.map((tc) => structuredClone(tc)),
      ...(input.systemOut !== undefined ? { systemOut: input.systemOut } : {}),
      ...(input.systemErr !== undefined ? { systemErr: input.systemErr } : {}),
    });
    return this;
  }

  build(): JUnitTestSuites {
    let tests = 0;
    let failures = 0;
    let errors = 0;
    let skipped = 0;
    let time = 0;

    for (const s of this.suites) {
      tests += s.tests;
      failures += s.failures;
      errors += s.errors;
      skipped += s.skipped;
      time += s.time ?? 0;
    }

    return {
      ...(this.name ? { name: this.name } : {}),
      tests,
      failures,
      errors,
      skipped,
      time: Number(time.toFixed(6)),
      suites: this.suites.map((s) => structuredClone(s)),
    };
  }

  toXml(): string {
    return serializeJUnit(this.build());
  }
}

export function serializeJUnit(report: JUnitTestSuites): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const rootAttrs: string[] = [];
  if (report.name) rootAttrs.push(`name="${escapeXmlAttr(report.name)}"`);
  rootAttrs.push(`tests="${formatNonNegInt(report.tests)}"`);
  rootAttrs.push(`failures="${formatNonNegInt(report.failures)}"`);
  rootAttrs.push(`errors="${formatNonNegInt(report.errors)}"`);
  rootAttrs.push(`skipped="${formatNonNegInt(report.skipped)}"`);
  if (report.time !== undefined) rootAttrs.push(`time="${formatSeconds(report.time)}"`);

  lines.push(`<testsuites ${rootAttrs.join(' ')}>`);

  for (const suite of report.suites) {
    const suiteAttrs: string[] = [
      `name="${escapeXmlAttr(suite.name)}"`,
      `tests="${formatNonNegInt(suite.tests)}"`,
      `failures="${formatNonNegInt(suite.failures)}"`,
      `errors="${formatNonNegInt(suite.errors)}"`,
      `skipped="${formatNonNegInt(suite.skipped)}"`,
    ];
    if (suite.time !== undefined) suiteAttrs.push(`time="${formatSeconds(suite.time)}"`);
    if (suite.timestamp) suiteAttrs.push(`timestamp="${escapeXmlAttr(suite.timestamp)}"`);
    if (suite.hostname) suiteAttrs.push(`hostname="${escapeXmlAttr(suite.hostname)}"`);
    if (suite.file) suiteAttrs.push(`file="${escapeXmlAttr(suite.file)}"`);

    lines.push(`  <testsuite ${suiteAttrs.join(' ')}>`);

    if (suite.properties && suite.properties.length > 0) {
      lines.push('    <properties>');
      for (const prop of suite.properties) {
        lines.push(`      <property name="${escapeXmlAttr(prop.name)}" value="${escapeXmlAttr(prop.value)}"/>`);
      }
      lines.push('    </properties>');
    }

    for (const tc of suite.testcases) {
      const tcAttrs: string[] = [`name="${escapeXmlAttr(tc.name)}"`];
      if (tc.classname) tcAttrs.push(`classname="${escapeXmlAttr(tc.classname)}"`);
      if (tc.time !== undefined) tcAttrs.push(`time="${formatSeconds(tc.time)}"`);
      if (tc.file) tcAttrs.push(`file="${escapeXmlAttr(tc.file)}"`);
      if (tc.line !== undefined && Number.isFinite(tc.line)) {
        tcAttrs.push(`line="${Math.trunc(tc.line)}"`);
      }
      if (tc.assertions !== undefined && Number.isFinite(tc.assertions)) {
        tcAttrs.push(`assertions="${Math.max(0, Math.trunc(tc.assertions))}"`);
      }

      const hasChildren =
        Boolean(tc.skipped) ||
        (tc.failures !== undefined && tc.failures.length > 0) ||
        (tc.errors !== undefined && tc.errors.length > 0) ||
        tc.systemOut !== undefined ||
        tc.systemErr !== undefined;

      if (!hasChildren) {
        lines.push(`    <testcase ${tcAttrs.join(' ')}/>`);
        continue;
      }

      lines.push(`    <testcase ${tcAttrs.join(' ')}>`);

      if (tc.skipped) {
        if (typeof tc.skipped === 'object' && tc.skipped.message) {
          lines.push(`      <skipped message="${escapeXmlAttr(tc.skipped.message)}"/>`);
        } else {
          lines.push('      <skipped/>');
        }
      }

      for (const fail of tc.failures ?? []) {
        lines.push(renderFailureTag('failure', fail));
      }
      for (const err of tc.errors ?? []) {
        lines.push(renderFailureTag('error', err));
      }
      if (tc.systemOut !== undefined) {
        lines.push(`      <system-out>${escapeXmlText(tc.systemOut)}</system-out>`);
      }
      if (tc.systemErr !== undefined) {
        lines.push(`      <system-err>${escapeXmlText(tc.systemErr)}</system-err>`);
      }

      lines.push('    </testcase>');
    }

    if (suite.systemOut !== undefined) {
      lines.push(`    <system-out>${escapeXmlText(suite.systemOut)}</system-out>`);
    }
    if (suite.systemErr !== undefined) {
      lines.push(`    <system-err>${escapeXmlText(suite.systemErr)}</system-err>`);
    }

    lines.push('  </testsuite>');
  }

  lines.push('</testsuites>');
  return lines.join('\n') + '\n';
}

function renderFailureTag(tag: 'failure' | 'error', item: JUnitFailure): string {
  const attrs: string[] = [`message="${escapeXmlAttr(item.message)}"`];
  if (item.type) attrs.push(`type="${escapeXmlAttr(item.type)}"`);
  if (item.details !== undefined && item.details.length > 0) {
    return `      <${tag} ${attrs.join(' ')}>${escapeXmlText(item.details)}</${tag}>`;
  }
  return `      <${tag} ${attrs.join(' ')}/>`;
}

function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0';
  return Number(sec.toFixed(6)).toString();
}

function formatNonNegInt(val: number): string {
  if (!Number.isFinite(val) || val < 0) return '0';
  return String(Math.trunc(val));
}

interface InheritedSuiteContext {
  properties: JUnitProperty[];
  systemOutParts: string[];
  systemErrParts: string[];
  file?: string;
  hostname?: string;
  timestamp?: string;
}

interface CollectedSuiteEntry {
  node: XmlNode;
  inherited: InheritedSuiteContext;
}

/**
 * Parses JUnit XML dialects from Jenkins, Vitest, Jest, Pytest, Maven Surefire, Go, and GitLab CI.
 * Supports `<testsuites>`, single `<testsuite>`, nested `<testsuite>`, and XML namespace prefixes.
 */
export function parseJUnit(xml: string): JUnitTestSuites {
  const root = parseXmlDocument(xml);
  const suiteEntries: CollectedSuiteEntry[] = [];
  const rootTag = localTag(root.tag);
  const emptyInherited: InheritedSuiteContext = {
    properties: [],
    systemOutParts: [],
    systemErrParts: [],
  };

  if (rootTag === 'testsuites') {
    for (const child of root.children) {
      if (localTag(child.tag) === 'testsuite') {
        collectSuites(child, emptyInherited, suiteEntries);
      }
    }
  } else if (rootTag === 'testsuite') {
    collectSuites(root, emptyInherited, suiteEntries);
  } else {
    throw new Error(`Unsupported JUnit root element <${root.tag}>; expected <testsuites> or <testsuite>`);
  }

  const suites = suiteEntries.map(({ node, inherited }) => parseSuiteNode(node, inherited));

  let totalTests = 0;
  let totalFailures = 0;
  let totalErrors = 0;
  let totalSkipped = 0;
  let totalTime = 0;
  let hasAnyTime = false;

  for (const s of suites) {
    totalTests += s.tests;
    totalFailures += s.failures;
    totalErrors += s.errors;
    totalSkipped += s.skipped;
    if (s.time !== undefined) {
      totalTime += s.time;
      hasAnyTime = true;
    }
  }

  const rootTime = parseOptNonNegativeFloat(root.attributes['time']);

  return {
    ...(rootTag === 'testsuites' && root.attributes['name'] ? { name: root.attributes['name'] } : {}),
    tests: suites.length > 0 ? totalTests : (parseOptNonNegativeInt(root.attributes['tests']) ?? 0),
    failures: suites.length > 0 ? totalFailures : (parseOptNonNegativeInt(root.attributes['failures']) ?? 0),
    errors: suites.length > 0 ? totalErrors : (parseOptNonNegativeInt(root.attributes['errors']) ?? 0),
    skipped: suites.length > 0 ? totalSkipped : (parseOptNonNegativeInt(root.attributes['skipped']) ?? 0),
    ...(rootTime !== undefined ? { time: rootTime } : hasAnyTime ? { time: Number(totalTime.toFixed(6)) } : {}),
    suites,
  };
}

function extractDirectSuiteMeta(node: XmlNode): {
  properties: JUnitProperty[];
  systemOutParts: string[];
  systemErrParts: string[];
} {
  const properties: JUnitProperty[] = [];
  const systemOutParts: string[] = [];
  const systemErrParts: string[] = [];

  for (const child of node.children) {
    const cTag = localTag(child.tag);
    if (cTag === 'properties') {
      for (const p of child.children) {
        if (localTag(p.tag) === 'property' && p.attributes['name']) {
          properties.push({
            name: p.attributes['name'],
            value: p.attributes['value'] ?? p.text,
          });
        }
      }
    } else if (cTag === 'system-out') {
      systemOutParts.push(child.text);
    } else if (cTag === 'system-err') {
      systemErrParts.push(child.text);
    }
  }
  return { properties, systemOutParts, systemErrParts };
}

function collectSuites(node: XmlNode, inherited: InheritedSuiteContext, acc: CollectedSuiteEntry[]): void {
  const hasDirectCases = node.children.some((c) => localTag(c.tag) === 'testcase');
  const nestedSuites = node.children.filter((c) => localTag(c.tag) === 'testsuite');

  if (hasDirectCases || nestedSuites.length === 0) {
    acc.push({ node, inherited });
    for (const nested of nestedSuites) {
      collectSuites(
        nested,
        {
          properties: [],
          systemOutParts: [],
          systemErrParts: [],
          file: node.attributes['file'] ?? inherited.file,
          hostname: node.attributes['hostname'] ?? inherited.hostname,
          timestamp: node.attributes['timestamp'] ?? inherited.timestamp,
        },
        acc,
      );
    }
    return;
  }

  // Wrapper <testsuite> with no direct <testcase> elements: propagate its metadata to nested suites
  const ownMeta = extractDirectSuiteMeta(node);
  const nextInherited: InheritedSuiteContext = {
    properties: [...inherited.properties, ...ownMeta.properties],
    systemOutParts: [...inherited.systemOutParts, ...ownMeta.systemOutParts],
    systemErrParts: [...inherited.systemErrParts, ...ownMeta.systemErrParts],
    file: node.attributes['file'] ?? inherited.file,
    hostname: node.attributes['hostname'] ?? inherited.hostname,
    timestamp: node.attributes['timestamp'] ?? inherited.timestamp,
  };
  for (const nested of nestedSuites) {
    collectSuites(nested, nextInherited, acc);
  }
}

function parseSuiteNode(node: XmlNode, inherited: InheritedSuiteContext): JUnitTestSuite {
  const ownMeta = extractDirectSuiteMeta(node);
  const properties = [...inherited.properties, ...ownMeta.properties];
  const systemOutParts = [...inherited.systemOutParts, ...ownMeta.systemOutParts];
  const systemErrParts = [...inherited.systemErrParts, ...ownMeta.systemErrParts];
  const testcases: JUnitTestCase[] = [];

  for (const child of node.children) {
    if (localTag(child.tag) === 'testcase') {
      testcases.push(parseTestCaseNode(child));
    }
  }

  let computedFailures = 0;
  let computedErrors = 0;
  let computedSkipped = 0;
  let computedTime = 0;
  let hasCaseTime = false;

  for (const tc of testcases) {
    if (tc.failures && tc.failures.length > 0) computedFailures++;
    if (tc.errors && tc.errors.length > 0) computedErrors++;
    if (tc.skipped) computedSkipped++;
    if (tc.time !== undefined) {
      computedTime += tc.time;
      hasCaseTime = true;
    }
  }

  const suiteTime = parseOptNonNegativeFloat(node.attributes['time']);
  const disabledCount = parseOptNonNegativeInt(node.attributes['disabled']) ?? 0;
  const timestamp = node.attributes['timestamp'] || inherited.timestamp;
  const hostname = node.attributes['hostname'] || inherited.hostname;
  const file = node.attributes['file'] || inherited.file;

  return {
    name: node.attributes['name'] ?? 'default',
    tests: testcases.length > 0 ? testcases.length : (parseOptNonNegativeInt(node.attributes['tests']) ?? 0),
    failures: testcases.length > 0 ? computedFailures : (parseOptNonNegativeInt(node.attributes['failures']) ?? 0),
    errors: testcases.length > 0 ? computedErrors : (parseOptNonNegativeInt(node.attributes['errors']) ?? 0),
    skipped:
      testcases.length > 0
        ? computedSkipped
        : (parseOptNonNegativeInt(node.attributes['skipped']) ?? 0) + disabledCount,
    ...(suiteTime !== undefined ? { time: suiteTime } : hasCaseTime ? { time: Number(computedTime.toFixed(6)) } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(hostname ? { hostname } : {}),
    ...(file ? { file } : {}),
    ...(properties.length > 0 ? { properties } : {}),
    testcases,
    ...(systemOutParts.length > 0 ? { systemOut: systemOutParts.join('\n') } : {}),
    ...(systemErrParts.length > 0 ? { systemErr: systemErrParts.join('\n') } : {}),
  };
}

function parseTestCaseNode(node: XmlNode): JUnitTestCase {
  const failures: JUnitFailure[] = [];
  const errors: JUnitFailure[] = [];
  let skipped: JUnitTestCase['skipped'];
  const systemOutParts: string[] = [];
  const systemErrParts: string[] = [];

  for (const child of node.children) {
    const cTag = localTag(child.tag);
    if (cTag === 'failure') {
      const attrMsg = child.attributes['message']?.trim() ? child.attributes['message'] : undefined;
      failures.push({
        message: attrMsg ?? (child.text.trim().split('\n')[0] || 'Test failed'),
        ...(child.attributes['type'] ? { type: child.attributes['type'] } : {}),
        ...(child.text.length > 0 ? { details: child.text } : {}),
      });
    } else if (cTag === 'error') {
      const attrMsg = child.attributes['message']?.trim() ? child.attributes['message'] : undefined;
      errors.push({
        message: attrMsg ?? (child.text.trim().split('\n')[0] || 'Test error'),
        ...(child.attributes['type'] ? { type: child.attributes['type'] } : {}),
        ...(child.text.length > 0 ? { details: child.text } : {}),
      });
    } else if (cTag === 'skipped') {
      skipped = child.attributes['message'] ? { message: child.attributes['message'] } : true;
    } else if (cTag === 'system-out') {
      systemOutParts.push(child.text);
    } else if (cTag === 'system-err') {
      systemErrParts.push(child.text);
    }
  }

  const time = parseOptNonNegativeFloat(node.attributes['time']);
  const line = parseOptInt(node.attributes['line']);
  const assertions = parseOptNonNegativeInt(node.attributes['assertions']);

  return {
    name: node.attributes['name'] ?? 'unnamed',
    ...(node.attributes['classname'] ? { classname: node.attributes['classname'] } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(node.attributes['file'] ? { file: node.attributes['file'] } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(assertions !== undefined ? { assertions } : {}),
    ...(skipped !== undefined ? { skipped } : {}),
    ...(failures.length > 0 ? { failures } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    ...(systemOutParts.length > 0 ? { systemOut: systemOutParts.join('\n') } : {}),
    ...(systemErrParts.length > 0 ? { systemErr: systemErrParts.join('\n') } : {}),
  };
}

export function mergeJUnitReports(reports: readonly JUnitTestSuites[], name?: string): JUnitTestSuites {
  const suites: JUnitTestSuite[] = [];
  let tests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  let time = 0;

  for (const r of reports) {
    for (const s of r.suites) {
      suites.push(structuredClone(s));
      tests += s.tests;
      failures += s.failures;
      errors += s.errors;
      skipped += s.skipped;
      time += s.time ?? 0;
    }
  }

  return {
    ...(name ? { name } : {}),
    tests,
    failures,
    errors,
    skipped,
    time: Number(time.toFixed(6)),
    suites,
  };
}

function parseOptInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseOptNonNegativeInt(raw: string | undefined): number | undefined {
  const n = parseOptInt(raw);
  return n !== undefined && n >= 0 ? n : undefined;
}

function parseOptNonNegativeFloat(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return undefined;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

#!/usr/bin/env node

// src/cli.ts
import { realpathSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// src/xml.ts
function stripInvalidXml10Chars(input) {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 55296 && code <= 56319) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 56320 && next <= 57343) {
        out += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 56320 && code <= 57343) {
      continue;
    }
    if (code === 9 || code === 10 || code === 13 || code >= 32 && code <= 55295 || code >= 57344 && code <= 65533) {
      out += input[i];
    }
  }
  return out;
}
function escapeXmlText(input) {
  const clean = stripInvalidXml10Chars(input);
  return clean.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeXmlAttr(input) {
  return escapeXmlText(input).replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#9;");
}
function decodeXmlEntities(input) {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (full, entity) => {
    switch (entity) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        let codePoint = NaN;
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          codePoint = Number.parseInt(entity.slice(2), 16);
        } else if (entity.startsWith("#")) {
          codePoint = Number.parseInt(entity.slice(1), 10);
        }
        if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 1114111 && !(codePoint >= 55296 && codePoint <= 57343)) {
          return stripInvalidXml10Chars(String.fromCodePoint(codePoint));
        }
        return full;
      }
    }
  });
}
var MAX_XML_DEPTH = 128;
function parseXmlDocument(xml) {
  const src = xml.trim();
  if (!src) {
    throw new Error("XML input is empty");
  }
  let pos = 0;
  const len = src.length;
  const stack = [];
  let root = null;
  while (pos < len) {
    const lt = src.indexOf("<", pos);
    if (lt === -1) {
      const trailing = src.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeXmlEntities(trailing);
      } else if (trailing.trim().length > 0) {
        throw new Error("Unexpected text outside XML root element");
      }
      break;
    }
    if (lt > pos) {
      const chunk = src.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1].text += decodeXmlEntities(chunk);
      } else if (chunk.trim().length > 0) {
        throw new Error("Unexpected text outside XML root element");
      }
    }
    if (src.startsWith("<!--", lt)) {
      const endComment = src.indexOf("-->", lt + 4);
      if (endComment === -1) {
        throw new Error("Unterminated XML comment");
      }
      pos = endComment + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const endCdata = src.indexOf("]]>", lt + 9);
      if (endCdata === -1) {
        throw new Error("Unterminated XML CDATA section");
      }
      if (stack.length === 0) {
        throw new Error("CDATA section outside root element");
      }
      stack[stack.length - 1].text += src.slice(lt + 9, endCdata);
      pos = endCdata + 3;
      continue;
    }
    if (src.startsWith("<?", lt)) {
      const endPi = src.indexOf("?>", lt + 2);
      if (endPi === -1) {
        throw new Error("Unterminated XML processing instruction");
      }
      pos = endPi + 2;
      continue;
    }
    if (src.startsWith("<!", lt)) {
      let depth = 1;
      let cursor2 = lt + 2;
      let inQuote = null;
      while (cursor2 < len && depth > 0) {
        if (!inQuote && src.startsWith("<!--", cursor2)) {
          const endDeclComment = src.indexOf("-->", cursor2 + 4);
          if (endDeclComment === -1) {
            throw new Error("Unterminated XML comment inside declaration");
          }
          cursor2 = endDeclComment + 3;
          continue;
        }
        if (!inQuote && src.startsWith("<?", cursor2)) {
          const endDeclPi = src.indexOf("?>", cursor2 + 2);
          if (endDeclPi === -1) {
            throw new Error("Unterminated XML processing instruction inside declaration");
          }
          cursor2 = endDeclPi + 2;
          continue;
        }
        const ch = src[cursor2];
        if (inQuote) {
          if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === "<") {
          depth++;
        } else if (ch === ">") {
          depth--;
        }
        cursor2++;
      }
      if (depth !== 0) {
        throw new Error("Unterminated XML declaration");
      }
      pos = cursor2;
      continue;
    }
    if (src.startsWith("</", lt)) {
      const gt = src.indexOf(">", lt + 2);
      if (gt === -1) {
        throw new Error("Unterminated closing tag");
      }
      const closeName = src.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        throw new Error(`Mismatched XML closing tag </${closeName}> (expected </${top?.tag ?? "none"}>)`);
      }
      pos = gt + 1;
      continue;
    }
    let cursor = lt + 1;
    while (cursor < len && !/[\s/>]/.test(src[cursor])) {
      cursor++;
    }
    const tagName = src.slice(lt + 1, cursor);
    if (!tagName) {
      throw new Error(`Malformed XML tag at offset ${lt}`);
    }
    const attributes = /* @__PURE__ */ Object.create(null);
    let selfClosing = false;
    while (cursor < len) {
      while (cursor < len && /\s/.test(src[cursor])) cursor++;
      if (cursor >= len) {
        throw new Error(`Unterminated XML opening tag <${tagName}>`);
      }
      if (src[cursor] === ">") {
        cursor++;
        break;
      }
      if (src.startsWith("/>", cursor)) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && !/[\s=/>]/.test(src[cursor])) cursor++;
      const attrName = src.slice(attrStart, cursor);
      if (!attrName) {
        throw new Error(`Malformed attribute in <${tagName}> at offset ${cursor}`);
      }
      while (cursor < len && /\s/.test(src[cursor])) cursor++;
      if (src[cursor] !== "=") {
        throw new Error(`Malformed XML attribute "${attrName}" missing "=" in <${tagName}>`);
      }
      cursor++;
      while (cursor < len && /\s/.test(src[cursor])) cursor++;
      const quote = src[cursor];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Unquoted attribute "${attrName}" in <${tagName}>`);
      }
      cursor++;
      const valStart = cursor;
      const valEnd = src.indexOf(quote, valStart);
      if (valEnd === -1) {
        throw new Error(`Unterminated attribute "${attrName}" in <${tagName}>`);
      }
      attributes[attrName] = decodeXmlEntities(src.slice(valStart, valEnd));
      cursor = valEnd + 1;
    }
    const node = {
      tag: tagName,
      attributes,
      children: [],
      text: ""
    };
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      if (root !== null) {
        throw new Error("Multiple XML root elements found");
      }
      root = node;
    }
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) {
        throw new Error(`XML nesting exceeds maximum depth (${MAX_XML_DEPTH})`);
      }
      stack.push(node);
    }
    pos = cursor;
  }
  if (stack.length > 0) {
    throw new Error(`Unclosed XML element <${stack[stack.length - 1].tag}>`);
  }
  if (!root) {
    throw new Error("No XML root element found");
  }
  return root;
}

// src/junit.ts
function localTag(tag) {
  const idx = tag.indexOf(":");
  return idx === -1 ? tag : tag.slice(idx + 1);
}
var JUnitBuilder = class {
  name;
  suites = [];
  constructor(name) {
    this.name = name;
  }
  addSuite(input) {
    let failures = 0;
    let errors = 0;
    let skipped = 0;
    let computedTime = 0;
    for (const tc of input.testcases) {
      if (tc.failures && tc.failures.length > 0) failures++;
      if (tc.errors && tc.errors.length > 0) errors++;
      if (tc.skipped) skipped++;
      if (typeof tc.time === "number" && Number.isFinite(tc.time)) {
        computedTime += tc.time;
      }
    }
    this.suites.push({
      name: input.name,
      tests: input.testcases.length,
      failures,
      errors,
      skipped,
      time: input.time ?? Number(computedTime.toFixed(6)),
      ...input.timestamp ? { timestamp: input.timestamp } : {},
      ...input.hostname ? { hostname: input.hostname } : {},
      ...input.file ? { file: input.file } : {},
      ...input.properties ? { properties: input.properties } : {},
      testcases: input.testcases.map((tc) => structuredClone(tc)),
      ...input.systemOut !== void 0 ? { systemOut: input.systemOut } : {},
      ...input.systemErr !== void 0 ? { systemErr: input.systemErr } : {}
    });
    return this;
  }
  build() {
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
      ...this.name ? { name: this.name } : {},
      tests,
      failures,
      errors,
      skipped,
      time: Number(time.toFixed(6)),
      suites: this.suites.map((s) => structuredClone(s))
    };
  }
  toXml() {
    return serializeJUnit(this.build());
  }
};
function serializeJUnit(report) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
  const rootAttrs = [];
  if (report.name) rootAttrs.push(`name="${escapeXmlAttr(report.name)}"`);
  rootAttrs.push(`tests="${report.tests}"`);
  rootAttrs.push(`failures="${report.failures}"`);
  rootAttrs.push(`errors="${report.errors}"`);
  rootAttrs.push(`skipped="${report.skipped}"`);
  if (report.time !== void 0) rootAttrs.push(`time="${formatSeconds(report.time)}"`);
  lines.push(`<testsuites ${rootAttrs.join(" ")}>`);
  for (const suite of report.suites) {
    const suiteAttrs = [
      `name="${escapeXmlAttr(suite.name)}"`,
      `tests="${suite.tests}"`,
      `failures="${suite.failures}"`,
      `errors="${suite.errors}"`,
      `skipped="${suite.skipped}"`
    ];
    if (suite.time !== void 0) suiteAttrs.push(`time="${formatSeconds(suite.time)}"`);
    if (suite.timestamp) suiteAttrs.push(`timestamp="${escapeXmlAttr(suite.timestamp)}"`);
    if (suite.hostname) suiteAttrs.push(`hostname="${escapeXmlAttr(suite.hostname)}"`);
    if (suite.file) suiteAttrs.push(`file="${escapeXmlAttr(suite.file)}"`);
    lines.push(`  <testsuite ${suiteAttrs.join(" ")}>`);
    if (suite.properties && suite.properties.length > 0) {
      lines.push("    <properties>");
      for (const prop of suite.properties) {
        lines.push(`      <property name="${escapeXmlAttr(prop.name)}" value="${escapeXmlAttr(prop.value)}"/>`);
      }
      lines.push("    </properties>");
    }
    for (const tc of suite.testcases) {
      const tcAttrs = [`name="${escapeXmlAttr(tc.name)}"`];
      if (tc.classname) tcAttrs.push(`classname="${escapeXmlAttr(tc.classname)}"`);
      if (tc.time !== void 0) tcAttrs.push(`time="${formatSeconds(tc.time)}"`);
      if (tc.file) tcAttrs.push(`file="${escapeXmlAttr(tc.file)}"`);
      if (tc.line !== void 0) tcAttrs.push(`line="${tc.line}"`);
      if (tc.assertions !== void 0) tcAttrs.push(`assertions="${tc.assertions}"`);
      const hasChildren = Boolean(tc.skipped) || tc.failures !== void 0 && tc.failures.length > 0 || tc.errors !== void 0 && tc.errors.length > 0 || tc.systemOut !== void 0 || tc.systemErr !== void 0;
      if (!hasChildren) {
        lines.push(`    <testcase ${tcAttrs.join(" ")}/>`);
        continue;
      }
      lines.push(`    <testcase ${tcAttrs.join(" ")}>`);
      if (tc.skipped) {
        if (typeof tc.skipped === "object" && tc.skipped.message) {
          lines.push(`      <skipped message="${escapeXmlAttr(tc.skipped.message)}"/>`);
        } else {
          lines.push("      <skipped/>");
        }
      }
      for (const fail of tc.failures ?? []) {
        lines.push(renderFailureTag("failure", fail));
      }
      for (const err of tc.errors ?? []) {
        lines.push(renderFailureTag("error", err));
      }
      if (tc.systemOut !== void 0) {
        lines.push(`      <system-out>${escapeXmlText(tc.systemOut)}</system-out>`);
      }
      if (tc.systemErr !== void 0) {
        lines.push(`      <system-err>${escapeXmlText(tc.systemErr)}</system-err>`);
      }
      lines.push("    </testcase>");
    }
    if (suite.systemOut !== void 0) {
      lines.push(`    <system-out>${escapeXmlText(suite.systemOut)}</system-out>`);
    }
    if (suite.systemErr !== void 0) {
      lines.push(`    <system-err>${escapeXmlText(suite.systemErr)}</system-err>`);
    }
    lines.push("  </testsuite>");
  }
  lines.push("</testsuites>");
  return lines.join("\n") + "\n";
}
function renderFailureTag(tag, item) {
  const attrs = [`message="${escapeXmlAttr(item.message)}"`];
  if (item.type) attrs.push(`type="${escapeXmlAttr(item.type)}"`);
  if (item.details !== void 0 && item.details.length > 0) {
    return `      <${tag} ${attrs.join(" ")}>${escapeXmlText(item.details)}</${tag}>`;
  }
  return `      <${tag} ${attrs.join(" ")}/>`;
}
function formatSeconds(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0";
  return Number(sec.toFixed(6)).toString();
}
function parseJUnit(xml) {
  const root = parseXmlDocument(xml);
  const suiteNodes = [];
  const rootTag = localTag(root.tag);
  if (rootTag === "testsuites") {
    for (const child of root.children) {
      if (localTag(child.tag) === "testsuite") {
        collectSuites(child, suiteNodes);
      }
    }
  } else if (rootTag === "testsuite") {
    collectSuites(root, suiteNodes);
  } else {
    throw new Error(`Unsupported JUnit root element <${root.tag}>; expected <testsuites> or <testsuite>`);
  }
  const suites = suiteNodes.map(parseSuiteNode);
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
    if (s.time !== void 0) {
      totalTime += s.time;
      hasAnyTime = true;
    }
  }
  const rootTime = parseOptFloat(root.attributes["time"]);
  return {
    ...rootTag === "testsuites" && root.attributes["name"] ? { name: root.attributes["name"] } : {},
    tests: suites.length > 0 ? totalTests : parseOptInt(root.attributes["tests"]) ?? 0,
    failures: suites.length > 0 ? totalFailures : parseOptInt(root.attributes["failures"]) ?? 0,
    errors: suites.length > 0 ? totalErrors : parseOptInt(root.attributes["errors"]) ?? 0,
    skipped: suites.length > 0 ? totalSkipped : parseOptInt(root.attributes["skipped"]) ?? 0,
    ...rootTime !== void 0 ? { time: rootTime } : hasAnyTime ? { time: Number(totalTime.toFixed(6)) } : {},
    suites
  };
}
function collectSuites(node, acc) {
  const hasDirectCases = node.children.some((c) => localTag(c.tag) === "testcase");
  const nestedSuites = node.children.filter((c) => localTag(c.tag) === "testsuite");
  if (hasDirectCases || nestedSuites.length === 0) {
    acc.push(node);
  }
  for (const nested of nestedSuites) {
    collectSuites(nested, acc);
  }
}
function parseSuiteNode(node) {
  const properties = [];
  const testcases = [];
  let systemOut;
  let systemErr;
  for (const child of node.children) {
    const cTag = localTag(child.tag);
    if (cTag === "properties") {
      for (const p of child.children) {
        if (localTag(p.tag) === "property" && p.attributes["name"]) {
          properties.push({
            name: p.attributes["name"],
            value: p.attributes["value"] ?? p.text
          });
        }
      }
    } else if (cTag === "testcase") {
      testcases.push(parseTestCaseNode(child));
    } else if (cTag === "system-out") {
      systemOut = child.text;
    } else if (cTag === "system-err") {
      systemErr = child.text;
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
    if (tc.time !== void 0) {
      computedTime += tc.time;
      hasCaseTime = true;
    }
  }
  const suiteTime = parseOptFloat(node.attributes["time"]);
  const disabledCount = parseOptInt(node.attributes["disabled"]) ?? 0;
  return {
    name: node.attributes["name"] ?? "default",
    tests: testcases.length > 0 ? testcases.length : parseOptInt(node.attributes["tests"]) ?? 0,
    failures: testcases.length > 0 ? computedFailures : parseOptInt(node.attributes["failures"]) ?? 0,
    errors: testcases.length > 0 ? computedErrors : parseOptInt(node.attributes["errors"]) ?? 0,
    skipped: testcases.length > 0 ? computedSkipped : (parseOptInt(node.attributes["skipped"]) ?? 0) + disabledCount,
    ...suiteTime !== void 0 ? { time: suiteTime } : hasCaseTime ? { time: Number(computedTime.toFixed(6)) } : {},
    ...node.attributes["timestamp"] ? { timestamp: node.attributes["timestamp"] } : {},
    ...node.attributes["hostname"] ? { hostname: node.attributes["hostname"] } : {},
    ...node.attributes["file"] ? { file: node.attributes["file"] } : {},
    ...properties.length > 0 ? { properties } : {},
    testcases,
    ...systemOut !== void 0 ? { systemOut } : {},
    ...systemErr !== void 0 ? { systemErr } : {}
  };
}
function parseTestCaseNode(node) {
  const failures = [];
  const errors = [];
  let skipped;
  let systemOut;
  let systemErr;
  for (const child of node.children) {
    const cTag = localTag(child.tag);
    if (cTag === "failure") {
      failures.push({
        message: child.attributes["message"] ?? (child.text.trim().split("\n")[0] || "Test failed"),
        ...child.attributes["type"] ? { type: child.attributes["type"] } : {},
        ...child.text.length > 0 ? { details: child.text } : {}
      });
    } else if (cTag === "error") {
      errors.push({
        message: child.attributes["message"] ?? (child.text.trim().split("\n")[0] || "Test error"),
        ...child.attributes["type"] ? { type: child.attributes["type"] } : {},
        ...child.text.length > 0 ? { details: child.text } : {}
      });
    } else if (cTag === "skipped") {
      skipped = child.attributes["message"] ? { message: child.attributes["message"] } : true;
    } else if (cTag === "system-out") {
      systemOut = child.text;
    } else if (cTag === "system-err") {
      systemErr = child.text;
    }
  }
  const time = parseOptFloat(node.attributes["time"]);
  const line = parseOptInt(node.attributes["line"]);
  const assertions = parseOptInt(node.attributes["assertions"]);
  return {
    name: node.attributes["name"] ?? "unnamed",
    ...node.attributes["classname"] ? { classname: node.attributes["classname"] } : {},
    ...time !== void 0 ? { time } : {},
    ...node.attributes["file"] ? { file: node.attributes["file"] } : {},
    ...line !== void 0 ? { line } : {},
    ...assertions !== void 0 ? { assertions } : {},
    ...skipped !== void 0 ? { skipped } : {},
    ...failures.length > 0 ? { failures } : {},
    ...errors.length > 0 ? { errors } : {},
    ...systemOut !== void 0 ? { systemOut } : {},
    ...systemErr !== void 0 ? { systemErr } : {}
  };
}
function mergeJUnitReports(reports, name) {
  const suites = [];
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
    ...name ? { name } : {},
    tests,
    failures,
    errors,
    skipped,
    time: Number(time.toFixed(6)),
    suites
  };
}
function parseOptInt(raw) {
  if (raw === void 0 || raw.trim() === "") return void 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : void 0;
}
function parseOptFloat(raw) {
  if (raw === void 0 || raw.trim() === "") return void 0;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : void 0;
}

// src/fingerprint.ts
var FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
var FNV_PRIME_64 = 0x100000001b3n;
var MASK_64 = 0xffffffffffffffffn;
function fnv1a64Hex(input) {
  const bytes = new TextEncoder().encode(input);
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]);
    hash = hash * FNV_PRIME_64 & MASK_64;
  }
  return hash.toString(16).padStart(16, "0");
}
function computeLineFingerprint(input) {
  const opts = typeof input === "string" ? { lineContent: input } : input;
  const canonicalLine = opts.lineContent.trim().replace(/\s+/g, " ");
  const payload = opts.ruleId ? `${opts.ruleId}\0${canonicalLine}` : canonicalLine;
  const scope = opts.scopeIndex ?? 1;
  return `${fnv1a64Hex(payload)}:${scope}`;
}
function stripFileScheme(raw) {
  let s = raw.trim().replace(/^file:\/\/localhost(?=\/|$)/i, "file://");
  if (s.startsWith("file:///")) {
    s = s.slice("file:///".length);
    if (!/^[A-Za-z]:/.test(s)) {
      s = "/" + s;
    }
  } else if (s.startsWith("file://")) {
    s = s.slice("file://".length);
  }
  return s;
}
function normalizeArtifactUri(rawPath, workspaceRoot) {
  let cleaned = stripFileScheme(rawPath).replace(/\\/g, "/");
  if (workspaceRoot) {
    let root = stripFileScheme(workspaceRoot).replace(/\\/g, "/").replace(/\/+$/, "");
    if (root.length > 0 && cleaned.startsWith(root + "/")) {
      cleaned = cleaned.slice(root.length + 1);
    } else if (cleaned === root) {
      cleaned = ".";
    }
  }
  cleaned = cleaned.replace(/^[A-Za-z]:\//, "");
  cleaned = cleaned.replace(/^\/+/, "");
  const parts = cleaned.split("/");
  const resolved = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(encodeUriSegment(part));
  }
  return resolved.length > 0 ? resolved.join("/") : "unknown";
}
function encodeUriSegment(segment) {
  let raw = segment;
  try {
    raw = decodeURIComponent(segment);
  } catch {
  }
  return encodeURIComponent(raw).replace(/%3A/gi, ":").replace(/%40/gi, "@");
}

// src/sarif.ts
var SARIF_SCHEMA_URL = "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json";
var VALID_LEVELS = /* @__PURE__ */ new Set(["error", "warning", "note", "none"]);
var VALID_KINDS = /* @__PURE__ */ new Set(["notApplicable", "pass", "fail", "review", "open", "informational"]);
var SarifBuilder = class {
  opts;
  rulesMap = /* @__PURE__ */ new Map();
  artifactsMap = /* @__PURE__ */ new Map();
  results = [];
  invocations = [];
  constructor(options) {
    if (!options.toolName || options.toolName.trim().length === 0) {
      throw new Error("SarifBuilder requires a non-empty toolName");
    }
    this.opts = options;
  }
  addRule(descriptor) {
    const existing = this.rulesMap.get(descriptor.id);
    if (existing) {
      existing.descriptor = { ...existing.descriptor, ...descriptor };
      return this;
    }
    this.rulesMap.set(descriptor.id, {
      index: this.rulesMap.size,
      descriptor: { ...descriptor }
    });
    return this;
  }
  addArtifact(uri, metadata) {
    const normalized = normalizeArtifactUri(uri, this.opts.workspaceRoot);
    const existing = this.artifactsMap.get(normalized);
    if (existing) {
      if (metadata) {
        existing.artifact = { ...existing.artifact, ...metadata, location: existing.artifact.location };
      }
      return existing.index;
    }
    const index = this.artifactsMap.size;
    this.artifactsMap.set(normalized, {
      index,
      artifact: {
        location: { uri: normalized, uriBaseId: "%SRCROOT%", index },
        ...metadata
      }
    });
    return index;
  }
  addInvocation(invocation) {
    this.invocations.push(invocation);
    return this;
  }
  addFinding(input) {
    let ruleEntry = this.rulesMap.get(input.ruleId);
    if (!ruleEntry) {
      this.addRule({ id: input.ruleId });
      ruleEntry = this.rulesMap.get(input.ruleId);
    }
    const result = {
      ruleId: input.ruleId,
      ruleIndex: ruleEntry.index,
      level: input.level ?? ruleEntry.descriptor.defaultConfiguration?.level ?? "warning",
      message: {
        text: input.message,
        ...input.markdownMessage ? { markdown: input.markdownMessage } : {}
      }
    };
    if (input.kind) {
      result.kind = input.kind;
    }
    if (input.file) {
      const normalizedUri = normalizeArtifactUri(input.file, this.opts.workspaceRoot);
      const artifactIndex = this.addArtifact(normalizedUri);
      const startLine = input.startLine !== void 0 && Number.isFinite(input.startLine) ? Math.max(1, Math.trunc(input.startLine)) : void 0;
      const startColumn = input.startColumn !== void 0 && Number.isFinite(input.startColumn) ? Math.max(1, Math.trunc(input.startColumn)) : void 0;
      const endLine = input.endLine !== void 0 && Number.isFinite(input.endLine) && startLine !== void 0 ? Math.max(startLine, Math.trunc(input.endLine)) : void 0;
      const sameLine = endLine === void 0 || startLine !== void 0 && endLine === startLine;
      const endColumn = input.endColumn !== void 0 && Number.isFinite(input.endColumn) ? Math.max(sameLine && startColumn !== void 0 ? startColumn : 1, Math.trunc(input.endColumn)) : void 0;
      result.locations = [
        {
          physicalLocation: {
            artifactLocation: {
              uri: normalizedUri,
              uriBaseId: "%SRCROOT%",
              index: artifactIndex
            },
            ...startLine !== void 0 ? {
              region: {
                startLine,
                ...startColumn !== void 0 ? { startColumn } : {},
                ...endLine !== void 0 ? { endLine } : {},
                ...endColumn !== void 0 ? { endColumn } : {},
                ...input.snippet !== void 0 ? { snippet: { text: input.snippet } } : {}
              }
            } : {}
          }
        }
      ];
    }
    const lineSource = input.lineContentForFingerprint ?? input.snippet;
    const partialFingerprints = {
      ...input.partialFingerprints ?? {}
    };
    if (!partialFingerprints["primaryLocationLineHash"] && lineSource !== void 0) {
      partialFingerprints["primaryLocationLineHash"] = computeLineFingerprint({
        lineContent: lineSource,
        ruleId: input.ruleId
      });
    }
    if (Object.keys(partialFingerprints).length > 0) {
      result.partialFingerprints = partialFingerprints;
    }
    if (input.fixes && input.fixes.length > 0) {
      result.fixes = input.fixes;
    }
    if (input.suppressions && input.suppressions.length > 0) {
      result.suppressions = input.suppressions;
    }
    if (input.properties && Object.keys(input.properties).length > 0) {
      result.properties = input.properties;
    }
    this.results.push(result);
    return this;
  }
  buildRun() {
    const rules = Array.from(this.rulesMap.values()).sort((a, b) => a.index - b.index).map((r) => r.descriptor);
    const artifacts = Array.from(this.artifactsMap.values()).sort((a, b) => a.index - b.index).map((a) => a.artifact);
    const run = {
      tool: {
        driver: {
          name: this.opts.toolName,
          ...this.opts.toolVersion ? {
            version: this.opts.toolVersion,
            .../^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(this.opts.toolVersion) ? { semanticVersion: this.opts.toolVersion } : {}
          } : {},
          ...this.opts.informationUri ? { informationUri: this.opts.informationUri } : {},
          ...this.opts.organization ? { organization: this.opts.organization } : {},
          ...rules.length > 0 ? { rules } : {}
        }
      },
      results: this.results.map((r) => structuredClone(r)),
      columnKind: "utf16CodeUnits"
    };
    if (artifacts.length > 0) {
      run.artifacts = artifacts;
      run.originalUriBaseIds = {
        "%SRCROOT%": {
          description: { text: "Repository root directory" }
        }
      };
    }
    if (this.invocations.length > 0) {
      run.invocations = this.invocations.map((inv) => structuredClone(inv));
    }
    if (this.opts.automationId) {
      run.automationDetails = { id: this.opts.automationId };
    }
    return run;
  }
  build() {
    return {
      $schema: SARIF_SCHEMA_URL,
      version: "2.1.0",
      runs: [this.buildRun()]
    };
  }
};
function validateSarifLog(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: [{ instancePath: "", message: "SARIF log must be a JSON object" }] };
  }
  if (input["version"] !== "2.1.0") {
    errors.push({
      instancePath: "/version",
      message: `Expected SARIF version "2.1.0", received ${JSON.stringify(input["version"])}`
    });
  }
  if (input["$schema"] !== void 0 && typeof input["$schema"] !== "string") {
    errors.push({ instancePath: "/$schema", message: "$schema must be a string URI when present" });
  }
  const runs = input["runs"];
  if (!Array.isArray(runs)) {
    errors.push({ instancePath: "/runs", message: "runs must be an array" });
    return { valid: false, errors };
  }
  runs.forEach((run, runIdx) => {
    const runPath = `/runs/${runIdx}`;
    if (!isPlainObject(run)) {
      errors.push({ instancePath: runPath, message: "Run entry must be an object" });
      return;
    }
    const tool = run["tool"];
    let rulesCount = 0;
    const ruleIds = /* @__PURE__ */ new Map();
    if (!isPlainObject(tool) || !isPlainObject(tool["driver"])) {
      errors.push({ instancePath: `${runPath}/tool/driver`, message: "tool.driver object is required" });
    } else {
      const driver = tool["driver"];
      if (typeof driver["name"] !== "string" || driver["name"].trim().length === 0) {
        errors.push({
          instancePath: `${runPath}/tool/driver/name`,
          message: "tool.driver.name must be a non-empty string"
        });
      }
      if (driver["rules"] !== void 0) {
        if (!Array.isArray(driver["rules"])) {
          errors.push({
            instancePath: `${runPath}/tool/driver/rules`,
            message: "tool.driver.rules must be an array"
          });
        } else {
          rulesCount = driver["rules"].length;
          driver["rules"].forEach((rule, rIdx) => {
            const rulePath = `${runPath}/tool/driver/rules/${rIdx}`;
            if (!isPlainObject(rule) || typeof rule["id"] !== "string" || rule["id"].trim().length === 0) {
              errors.push({ instancePath: `${rulePath}/id`, message: "Rule descriptor requires a non-empty string id" });
              return;
            }
            if (ruleIds.has(rule["id"])) {
              errors.push({
                instancePath: `${rulePath}/id`,
                message: `Duplicate rule id "${rule["id"]}" in tool.driver.rules`
              });
            } else {
              ruleIds.set(rule["id"], rIdx);
            }
          });
        }
      }
    }
    const artifacts = run["artifacts"];
    let artifactsList;
    if (artifacts !== void 0) {
      if (!Array.isArray(artifacts)) {
        errors.push({ instancePath: `${runPath}/artifacts`, message: "artifacts must be an array when present" });
      } else {
        artifactsList = artifacts;
        artifacts.forEach((artItem, aIdx) => {
          const artPath = `${runPath}/artifacts/${aIdx}`;
          if (!isPlainObject(artItem)) {
            errors.push({ instancePath: artPath, message: "artifact must be an object" });
            return;
          }
          const loc = artItem["location"];
          if (loc !== void 0) {
            if (!isPlainObject(loc)) {
              errors.push({ instancePath: `${artPath}/location`, message: "artifact.location must be an object" });
            } else if (loc["uri"] !== void 0 && (typeof loc["uri"] !== "string" || loc["uri"].trim().length === 0)) {
              errors.push({ instancePath: `${artPath}/location/uri`, message: "artifact.location.uri must be a non-empty string when present" });
            }
          }
        });
      }
    }
    const results = run["results"];
    if (!Array.isArray(results)) {
      errors.push({ instancePath: `${runPath}/results`, message: "results must be an array" });
      return;
    }
    results.forEach((res, resIdx) => {
      const resPath = `${runPath}/results/${resIdx}`;
      if (!isPlainObject(res)) {
        errors.push({ instancePath: resPath, message: "Result must be an object" });
        return;
      }
      if (res["ruleId"] !== void 0) {
        if (typeof res["ruleId"] !== "string" || res["ruleId"].trim().length === 0) {
          errors.push({ instancePath: `${resPath}/ruleId`, message: "ruleId must be a non-empty string when present" });
        }
      } else if (res["ruleIndex"] === void 0) {
        errors.push({
          instancePath: `${resPath}/ruleId`,
          message: "Result must specify at least ruleId or ruleIndex"
        });
      }
      if (res["ruleIndex"] !== void 0) {
        const ri = res["ruleIndex"];
        if (typeof ri !== "number" || !Number.isInteger(ri) || ri < 0 || ri >= rulesCount) {
          errors.push({
            instancePath: `${resPath}/ruleIndex`,
            message: `ruleIndex ${String(ri)} is out of bounds for rules array of length ${rulesCount}`
          });
        } else if (typeof res["ruleId"] === "string" && ruleIds.has(res["ruleId"])) {
          const expectedIdx = ruleIds.get(res["ruleId"]);
          if (expectedIdx !== ri) {
            errors.push({
              instancePath: `${resPath}/ruleIndex`,
              message: `ruleIndex ${ri} does not match rule "${res["ruleId"]}" at index ${expectedIdx}`
            });
          }
        }
      }
      if (res["level"] !== void 0 && (typeof res["level"] !== "string" || !VALID_LEVELS.has(res["level"]))) {
        errors.push({
          instancePath: `${resPath}/level`,
          message: `Invalid SARIF level ${JSON.stringify(res["level"])}`
        });
      }
      if (res["kind"] !== void 0 && (typeof res["kind"] !== "string" || !VALID_KINDS.has(res["kind"]))) {
        errors.push({
          instancePath: `${resPath}/kind`,
          message: `Invalid SARIF kind ${JSON.stringify(res["kind"])}`
        });
      }
      if (!isPlainObject(res["message"]) || typeof res["message"]["text"] !== "string" && typeof res["message"]["id"] !== "string") {
        errors.push({
          instancePath: `${resPath}/message/text`,
          message: "message must specify a string message.text or message.id"
        });
      }
      if (res["locations"] !== void 0) {
        if (!Array.isArray(res["locations"])) {
          errors.push({ instancePath: `${resPath}/locations`, message: "locations must be an array" });
        } else {
          res["locations"].forEach((loc, locIdx) => {
            const locPath = `${resPath}/locations/${locIdx}`;
            if (!isPlainObject(loc)) {
              errors.push({ instancePath: locPath, message: "Location must be an object" });
              return;
            }
            const phys = loc["physicalLocation"];
            if (phys !== void 0) {
              if (!isPlainObject(phys)) {
                errors.push({ instancePath: `${locPath}/physicalLocation`, message: "physicalLocation must be an object" });
                return;
              }
              const art = phys["artifactLocation"];
              if (art === void 0 && isPlainObject(phys["address"])) {
              } else if (!isPlainObject(art)) {
                errors.push({
                  instancePath: `${locPath}/physicalLocation/artifactLocation`,
                  message: "artifactLocation must be an object"
                });
              } else {
                const hasUri = art["uri"] !== void 0;
                const hasValidUri = typeof art["uri"] === "string" && art["uri"].trim().length > 0;
                const hasIndex = art["index"] !== void 0;
                if (hasUri && !hasValidUri) {
                  errors.push({
                    instancePath: `${locPath}/physicalLocation/artifactLocation/uri`,
                    message: "artifactLocation.uri must be a non-empty string"
                  });
                } else if (!hasUri && !hasIndex) {
                  errors.push({
                    instancePath: `${locPath}/physicalLocation/artifactLocation`,
                    message: "artifactLocation must specify either a non-empty uri or an integer index"
                  });
                }
                if (hasIndex) {
                  const ai = art["index"];
                  if (typeof ai !== "number" || !Number.isInteger(ai) || ai < 0 || artifactsList === void 0 || ai >= artifactsList.length) {
                    errors.push({
                      instancePath: `${locPath}/physicalLocation/artifactLocation/index`,
                      message: `artifactLocation.index ${String(ai)} is out of bounds`
                    });
                  } else if (hasValidUri) {
                    const targetArt = artifactsList[ai];
                    if (isPlainObject(targetArt) && isPlainObject(targetArt["location"]) && typeof targetArt["location"]["uri"] === "string" && targetArt["location"]["uri"] !== art["uri"]) {
                      errors.push({
                        instancePath: `${locPath}/physicalLocation/artifactLocation/index`,
                        message: `artifactLocation.index ${ai} points to "${targetArt["location"]["uri"]}" instead of "${art["uri"]}"`
                      });
                    }
                  }
                }
              }
              const reg = phys["region"];
              if (reg !== void 0) {
                validateRegion(reg, `${locPath}/physicalLocation/region`, errors);
              }
            }
          });
        }
      }
    });
  });
  return { valid: errors.length === 0, errors };
}
function validateRegion(reg, regPath, errors) {
  if (!isPlainObject(reg)) {
    errors.push({ instancePath: regPath, message: "region must be an object" });
    return;
  }
  const charOffset = reg["charOffset"];
  const byteOffset = reg["byteOffset"];
  const charLength = reg["charLength"];
  const byteLength = reg["byteLength"];
  if (charOffset !== void 0 && (typeof charOffset !== "number" || !Number.isInteger(charOffset) || charOffset < 0)) {
    errors.push({ instancePath: `${regPath}/charOffset`, message: "charOffset must be an integer >= 0" });
  }
  if (charLength !== void 0 && (typeof charLength !== "number" || !Number.isInteger(charLength) || charLength < 0)) {
    errors.push({ instancePath: `${regPath}/charLength`, message: "charLength must be an integer >= 0" });
  }
  if (byteOffset !== void 0 && (typeof byteOffset !== "number" || !Number.isInteger(byteOffset) || byteOffset < 0)) {
    errors.push({ instancePath: `${regPath}/byteOffset`, message: "byteOffset must be an integer >= 0" });
  }
  if (byteLength !== void 0 && (typeof byteLength !== "number" || !Number.isInteger(byteLength) || byteLength < 0)) {
    errors.push({ instancePath: `${regPath}/byteLength`, message: "byteLength must be an integer >= 0" });
  }
  const startLine = reg["startLine"];
  const hasOffsetAnchor = charOffset !== void 0 || byteOffset !== void 0;
  if (startLine === void 0) {
    if (!hasOffsetAnchor) {
      errors.push({
        instancePath: `${regPath}/startLine`,
        message: "startLine must be an integer >= 1 (unless charOffset or byteOffset is provided)"
      });
      return;
    }
    if (reg["startColumn"] !== void 0 || reg["endLine"] !== void 0 || reg["endColumn"] !== void 0) {
      errors.push({
        instancePath: `${regPath}/startLine`,
        message: "startLine is required when startColumn, endLine, or endColumn is present"
      });
    }
    return;
  }
  if (typeof startLine !== "number" || !Number.isInteger(startLine) || startLine < 1) {
    errors.push({ instancePath: `${regPath}/startLine`, message: "startLine must be an integer >= 1" });
    return;
  }
  const startColumn = reg["startColumn"];
  if (startColumn !== void 0 && (typeof startColumn !== "number" || !Number.isInteger(startColumn) || startColumn < 1)) {
    errors.push({ instancePath: `${regPath}/startColumn`, message: "startColumn must be an integer >= 1" });
  }
  const endLine = reg["endLine"];
  if (endLine !== void 0) {
    if (typeof endLine !== "number" || !Number.isInteger(endLine) || endLine < startLine) {
      errors.push({
        instancePath: `${regPath}/endLine`,
        message: `endLine (${String(endLine)}) must be an integer >= startLine (${startLine})`
      });
    }
  }
  const endColumn = reg["endColumn"];
  if (endColumn !== void 0) {
    if (typeof endColumn !== "number" || !Number.isInteger(endColumn) || endColumn < 1) {
      errors.push({ instancePath: `${regPath}/endColumn`, message: "endColumn must be an integer >= 1" });
    } else if ((endLine === void 0 || endLine === startLine) && typeof startColumn === "number" && endColumn < startColumn) {
      errors.push({
        instancePath: `${regPath}/endColumn`,
        message: `endColumn (${endColumn}) must be >= startColumn (${startColumn}) on the same line`
      });
    }
  }
}
function mergeSarifLogs(logs, options) {
  const combineByTool = options?.combineRunsByTool ?? true;
  const deduplicate = options?.deduplicateResults ?? true;
  if (!combineByTool) {
    return {
      $schema: SARIF_SCHEMA_URL,
      version: "2.1.0",
      runs: logs.flatMap((l) => l.runs.map((r) => structuredClone(r)))
    };
  }
  const mergedRuns = /* @__PURE__ */ new Map();
  for (const log of logs) {
    for (const run of log.runs) {
      const effectiveColumnKind = run.columnKind ?? "utf16CodeUnits";
      const driverKey = `${run.tool.driver.name}::${run.tool.driver.version ?? ""}::${effectiveColumnKind}`;
      let state = mergedRuns.get(driverKey);
      if (!state) {
        const { rules: _ignoredRules, ...driverMeta } = run.tool.driver;
        state = {
          driver: structuredClone(driverMeta),
          extensionsMap: /* @__PURE__ */ new Map(),
          rulesMap: /* @__PURE__ */ new Map(),
          artifactsMap: /* @__PURE__ */ new Map(),
          seenResults: /* @__PURE__ */ new Set(),
          results: [],
          invocations: [],
          originalUriBaseIds: {},
          ...run.columnKind ? { columnKind: run.columnKind } : {}
        };
        mergedRuns.set(driverKey, state);
      }
      if (run.automationDetails && !state.automationDetails) {
        state.automationDetails = structuredClone(run.automationDetails);
      }
      if (run.columnKind && !state.columnKind) {
        state.columnKind = run.columnKind;
      }
      for (const ext of run.tool.extensions ?? []) {
        const extKey = `${ext.name}::${ext.version ?? ""}`;
        if (!state.extensionsMap.has(extKey)) {
          state.extensionsMap.set(extKey, structuredClone(ext));
        }
      }
      if (run.originalUriBaseIds) {
        for (const [k, v] of Object.entries(run.originalUriBaseIds)) {
          if (!state.originalUriBaseIds[k]) {
            state.originalUriBaseIds[k] = structuredClone(v);
          }
        }
      }
      for (const rule of run.tool.driver.rules ?? []) {
        if (!state.rulesMap.has(rule.id)) {
          state.rulesMap.set(rule.id, {
            index: state.rulesMap.size,
            descriptor: structuredClone(rule)
          });
        }
      }
      for (const art of run.artifacts ?? []) {
        const uri = art?.location?.uri;
        if (uri && !state.artifactsMap.has(uri)) {
          const idx = state.artifactsMap.size;
          const cloned = structuredClone(art);
          if (cloned.location) {
            cloned.location.index = idx;
          }
          state.artifactsMap.set(uri, { index: idx, artifact: cloned });
        }
      }
      for (const inv of run.invocations ?? []) {
        state.invocations.push(structuredClone(inv));
      }
      for (const rawResult of run.results) {
        const res = structuredClone(rawResult);
        const resolvedRuleId = res.ruleId ?? (res.ruleIndex !== void 0 ? run.tool.driver.rules?.[res.ruleIndex]?.id : void 0) ?? "unknown-rule";
        res.ruleId = resolvedRuleId;
        let ruleEntry = state.rulesMap.get(resolvedRuleId);
        if (!ruleEntry) {
          const fallbackDesc = res.ruleIndex !== void 0 && run.tool.driver.rules?.[res.ruleIndex] ? structuredClone(run.tool.driver.rules[res.ruleIndex]) : { id: resolvedRuleId };
          ruleEntry = { index: state.rulesMap.size, descriptor: fallbackDesc };
          state.rulesMap.set(resolvedRuleId, ruleEntry);
        }
        res.ruleIndex = ruleEntry.index;
        for (const loc of res.locations ?? []) {
          const artLoc = loc.physicalLocation?.artifactLocation;
          if (artLoc && !artLoc.uri && artLoc.index !== void 0) {
            const indexedUri = run.artifacts?.[artLoc.index]?.location?.uri;
            if (indexedUri) artLoc.uri = indexedUri;
          }
          if (artLoc?.uri) {
            let artEntry = state.artifactsMap.get(artLoc.uri);
            if (!artEntry) {
              const idx = state.artifactsMap.size;
              artEntry = {
                index: idx,
                artifact: {
                  location: {
                    uri: artLoc.uri,
                    ...artLoc.uriBaseId ? { uriBaseId: artLoc.uriBaseId } : {},
                    index: idx
                  }
                }
              };
              state.artifactsMap.set(artLoc.uri, artEntry);
            }
            artLoc.index = artEntry.index;
          }
        }
        const effectiveLevel = resolveEffectiveResultLevel(res, run);
        const dedupKey = computeResultDedupKey(res, effectiveLevel);
        if (deduplicate && state.seenResults.has(dedupKey)) {
          continue;
        }
        state.seenResults.add(dedupKey);
        state.results.push(res);
      }
    }
  }
  const runs = [];
  for (const state of mergedRuns.values()) {
    const rules = Array.from(state.rulesMap.values()).sort((a, b) => a.index - b.index).map((r) => r.descriptor);
    const artifacts = Array.from(state.artifactsMap.values()).sort((a, b) => a.index - b.index).map((a) => a.artifact);
    const extensions = Array.from(state.extensionsMap.values());
    const run = {
      tool: {
        driver: {
          ...state.driver,
          ...rules.length > 0 ? { rules } : {}
        },
        ...extensions.length > 0 ? { extensions } : {}
      },
      results: state.results,
      columnKind: state.columnKind ?? "utf16CodeUnits"
    };
    if (artifacts.length > 0) run.artifacts = artifacts;
    if (Object.keys(state.originalUriBaseIds).length > 0) {
      run.originalUriBaseIds = state.originalUriBaseIds;
    }
    if (state.invocations.length > 0) run.invocations = state.invocations;
    if (state.automationDetails) run.automationDetails = state.automationDetails;
    runs.push(run);
  }
  return {
    $schema: SARIF_SCHEMA_URL,
    version: "2.1.0",
    runs
  };
}
function resolveEffectiveResultLevel(res, run, rulesById) {
  if (res.level !== void 0) return res.level;
  const indexedRule = res.ruleIndex !== void 0 ? run.tool.driver.rules?.[res.ruleIndex] : void 0;
  const rule = indexedRule ?? (res.ruleId ? rulesById ? rulesById.get(res.ruleId) : run.tool.driver.rules?.find((r) => r.id === res.ruleId) : void 0);
  return rule?.defaultConfiguration?.level ?? "warning";
}
function getResultMessageText(res) {
  const msg = res.message;
  return msg?.text ?? msg?.id ?? "";
}
function computeResultDedupKey(res, effectiveLevel) {
  const loc = res.locations?.[0]?.physicalLocation;
  const uri = loc?.artifactLocation?.uri ?? "";
  const line = loc?.region?.startLine ?? 0;
  const col = loc?.region?.startColumn ?? 0;
  const hash = res.partialFingerprints?.["primaryLocationLineHash"] ?? "";
  return `${res.ruleId ?? res.ruleIndex ?? ""}|${effectiveLevel ?? res.level ?? "warning"}|${uri}|${line}|${col}|${hash}|${getResultMessageText(res)}`;
}
function sarifToGitHubAnnotations(log) {
  const lines = [];
  for (const run of log.runs) {
    const toolName = run.tool.driver.name;
    const rulesById = new Map((run.tool.driver.rules ?? []).map((r) => [r.id, r]));
    for (const res of run.results) {
      if (res.suppressions && res.suppressions.length > 0) continue;
      const effectiveLevel = resolveEffectiveResultLevel(res, run, rulesById);
      if (effectiveLevel === "none" || res.kind === "pass" || res.kind === "notApplicable") continue;
      const severity = effectiveLevel === "error" ? "error" : effectiveLevel === "note" ? "notice" : "warning";
      const loc = res.locations?.[0]?.physicalLocation;
      const params = [];
      if (loc?.artifactLocation?.uri) {
        let decodedUri = loc.artifactLocation.uri;
        try {
          decodedUri = decodeURIComponent(decodedUri);
        } catch {
        }
        params.push(`file=${escapeActionProperty(decodedUri)}`);
      }
      if (loc?.region?.startLine !== void 0) {
        params.push(`line=${loc.region.startLine}`);
      }
      if (loc?.region?.endLine !== void 0) {
        params.push(`endLine=${loc.region.endLine}`);
      }
      if (loc?.region?.startColumn !== void 0) {
        params.push(`col=${loc.region.startColumn}`);
      }
      if (loc?.region?.endColumn !== void 0) {
        params.push(`endColumn=${loc.region.endColumn}`);
      }
      const effectiveRuleId = res.ruleId ?? (res.ruleIndex !== void 0 ? run.tool.driver.rules?.[res.ruleIndex]?.id : void 0) ?? "rule";
      params.push(`title=${escapeActionProperty(`${toolName} (${effectiveRuleId})`)}`);
      const paramBlock = params.length > 0 ? ` ${params.join(",")}` : "";
      lines.push(`::${severity}${paramBlock}::${escapeActionData(getResultMessageText(res))}`);
    }
  }
  return lines;
}
function escapeActionData(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeActionProperty(value) {
  return escapeActionData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}
function isPlainObject(val) {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

// src/convert.ts
var LEVEL_RANK = {
  error: 3,
  warning: 2,
  note: 1,
  none: 0
};
var VALID_FAIL_ON_LEVELS = /* @__PURE__ */ new Set(["error", "warning", "note"]);
function sarifToJUnit(log, options) {
  const failOn = options?.failOnLevel ?? "warning";
  if (!VALID_FAIL_ON_LEVELS.has(failOn)) {
    throw new RangeError(`Invalid failOnLevel "${String(failOn)}"; expected "error", "warning", or "note"`);
  }
  const thresholdRank = LEVEL_RANK[failOn];
  const includePassing = options?.includePassingRules ?? true;
  const builder = new JUnitBuilder("SARIF Static Analysis");
  for (const run of log.runs) {
    const toolName = run.tool.driver.name;
    const rulesById = new Map((run.tool.driver.rules ?? []).map((r) => [r.id, r]));
    const cases = [];
    const triggeredRules = /* @__PURE__ */ new Set();
    for (const res of run.results) {
      const effectiveRuleId = res.ruleId ?? (res.ruleIndex !== void 0 ? run.tool.driver.rules?.[res.ruleIndex]?.id : void 0) ?? "unknown-rule";
      triggeredRules.add(effectiveRuleId);
      const loc = res.locations?.[0]?.physicalLocation;
      const uri = loc?.artifactLocation?.uri;
      const line = loc?.region?.startLine;
      const col = loc?.region?.startColumn;
      const locLabel = uri ? `${uri}${line ? `:${line}` : ""}${col ? `:${col}` : ""}` : "global";
      const level = resolveEffectiveResultLevel(res, run, rulesById);
      const isSuppressed = Boolean(res.suppressions && res.suppressions.length > 0);
      if (isSuppressed) {
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...uri ? { file: uri } : {},
          ...line !== void 0 ? { line } : {},
          skipped: { message: "Suppressed finding" }
        });
        continue;
      }
      const shouldFail = LEVEL_RANK[level] >= thresholdRank && res.kind !== "pass" && res.kind !== "notApplicable";
      if (shouldFail) {
        const detailsLines = [
          `Rule: ${effectiveRuleId}`,
          `Severity: ${level}`,
          `Location: ${locLabel}`,
          `Message: ${res.message?.text ?? res.message?.id ?? ""}`
        ];
        if (loc?.region?.snippet?.text) {
          detailsLines.push(`Snippet: ${loc.region.snippet.text}`);
        }
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...uri ? { file: uri } : {},
          ...line !== void 0 ? { line } : {},
          failures: [
            {
              message: res.message?.text ?? res.message?.id ?? "",
              type: `${level}:${effectiveRuleId}`,
              details: detailsLines.join("\n")
            }
          ]
        });
      } else {
        cases.push({
          name: `[${effectiveRuleId}] ${locLabel}`,
          classname: `${toolName}.${effectiveRuleId}`,
          ...uri ? { file: uri } : {},
          ...line !== void 0 ? { line } : {}
        });
      }
    }
    if (includePassing) {
      for (const rule of run.tool.driver.rules ?? []) {
        if (!triggeredRules.has(rule.id)) {
          cases.push({
            name: `[${rule.id}] 0 findings`,
            classname: `${toolName}.${rule.id}`
          });
        }
      }
    }
    builder.addSuite({
      name: toolName,
      testcases: cases
    });
  }
  return builder.build();
}
var STACK_LOCATION_RE = /(?:at\s+.*?\(|@|(?<![A-Za-z0-9_./\\:-]))((?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/;
function junitToSarif(report, options) {
  const builder = new SarifBuilder({
    toolName: options?.toolName ?? report.name ?? "junit-test-runner",
    toolVersion: options?.toolVersion,
    workspaceRoot: options?.workspaceRoot
  });
  for (const suite of report.suites) {
    for (const tc of suite.testcases) {
      const ruleId = sanitizeRuleId(tc.classname ? `${tc.classname}.${tc.name}` : `${suite.name}.${tc.name}`);
      const allIssues = [
        ...(tc.failures ?? []).map((f) => ({ kind: "failure", item: f })),
        ...(tc.errors ?? []).map((e) => ({ kind: "error", item: e }))
      ];
      if (allIssues.length === 0) continue;
      builder.addRule({
        id: ruleId,
        name: tc.name,
        shortDescription: { text: `Test case: ${tc.name}` }
      });
      for (const { item } of allIssues) {
        let file = tc.file ?? suite.file;
        let startLine = tc.line;
        let startColumn;
        if ((!file || startLine === void 0) && item.details) {
          const match = STACK_LOCATION_RE.exec(item.details);
          if (match) {
            file = file ?? match[1];
            startLine = startLine ?? Number.parseInt(match[2], 10);
            if (match[3]) {
              startColumn = Number.parseInt(match[3], 10);
            }
          }
        }
        const message = item.message || `Test failed: ${tc.name}`;
        builder.addFinding({
          ruleId,
          level: "error",
          message,
          ...file ? { file } : {},
          ...startLine !== void 0 ? { startLine } : {},
          ...startColumn !== void 0 ? { startColumn } : {},
          lineContentForFingerprint: `${ruleId}:${message}`
        });
      }
    }
  }
  return builder.build();
}
function sanitizeRuleId(raw) {
  return raw.trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_.:/-]/g, "").slice(0, 160) || "junit.failure";
}

// src/node.ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
async function readSarifFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw);
  const validation = validateSarifLog(parsed);
  if (!validation.valid) {
    const summary = validation.errors.map((e) => `${e.instancePath || "/"}: ${e.message}`).join("; ");
    throw new Error(`Invalid SARIF 2.1.0 file "${filePath}": ${summary}`);
  }
  return parsed;
}
async function writeSarifFile(filePath, log) {
  const validation = validateSarifLog(log);
  if (!validation.valid) {
    const summary = validation.errors.map((e) => `${e.instancePath || "/"}: ${e.message}`).join("; ");
    throw new Error(`Refusing to write invalid SARIF 2.1.0 log: ${summary}`);
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(log, null, 2) + "\n", "utf8");
}
async function readJUnitFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  return parseJUnit(raw);
}
async function writeJUnitFile(filePath, report) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, serializeJUnit(report), "utf8");
}

// src/cli.ts
var HELP = `ci-report-kit \u2014 Zero-dependency OASIS SARIF 2.1.0 & JUnit XML toolkit

Usage:
  ci-report-kit validate <file.sarif|file.xml> [--json]
  ci-report-kit merge-sarif <input1.sarif> <input2.sarif> [...] -o <out.sarif>
  ci-report-kit merge-junit <input1.xml> <input2.xml> [...] -o <out.xml>
  ci-report-kit sarif-to-junit <input.sarif> [-o <out.xml>] [--fail-on error|warning|note]
  ci-report-kit junit-to-sarif <input.xml> [-o <out.sarif>] [--tool <name>]
  ci-report-kit annotate <input.sarif>
`;
async function runCli(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const cmd = argv[0];
  const rest = argv.slice(1);
  try {
    switch (cmd) {
      case "validate": {
        const { inputs, bools } = parseIoArgs(rest, /* @__PURE__ */ new Set(), /* @__PURE__ */ new Set(["json"]));
        const asJson = bools.has("json");
        const target = inputs[0];
        if (!target) throw new Error("validate requires a file path");
        const raw = await readFile2(target, "utf8");
        if (raw.trimStart().startsWith("<")) {
          const parsed = parseJUnit(raw);
          if (asJson) {
            process.stdout.write(
              JSON.stringify(
                {
                  valid: true,
                  format: "junit",
                  summary: {
                    suites: parsed.suites.length,
                    tests: parsed.tests,
                    failures: parsed.failures,
                    errors: parsed.errors
                  },
                  errors: []
                },
                null,
                2
              ) + "\n"
            );
          } else {
            process.stdout.write(
              `Valid JUnit XML: ${parsed.suites.length} suite(s), ${parsed.tests} test(s), ${parsed.failures} failure(s), ${parsed.errors} error(s)
`
            );
          }
          return 0;
        }
        const json = JSON.parse(raw);
        const res = validateSarifLog(json);
        if (!res.valid) {
          if (asJson) {
            process.stdout.write(
              JSON.stringify({ valid: false, format: "sarif", errors: res.errors }, null, 2) + "\n"
            );
          } else {
            for (const err of res.errors) {
              process.stderr.write(`ERROR ${err.instancePath || "/"}: ${err.message}
`);
            }
          }
          return 1;
        }
        if (asJson) {
          process.stdout.write(JSON.stringify({ valid: true, format: "sarif", errors: [] }, null, 2) + "\n");
        } else {
          process.stdout.write("Valid OASIS SARIF 2.1.0 log\n");
        }
        return 0;
      }
      case "merge-sarif": {
        const { inputs, output } = parseIoArgs(rest, /* @__PURE__ */ new Set(["output"]));
        if (inputs.length === 0) throw new Error("merge-sarif requires at least one input file");
        const logs = await Promise.all(inputs.map((f) => readSarifFile(f)));
        const merged = mergeSarifLogs(logs);
        if (output) {
          await writeSarifFile(output, merged);
        } else {
          process.stdout.write(JSON.stringify(merged, null, 2) + "\n");
        }
        return 0;
      }
      case "merge-junit": {
        const { inputs, output } = parseIoArgs(rest, /* @__PURE__ */ new Set(["output"]));
        if (inputs.length === 0) throw new Error("merge-junit requires at least one input file");
        const reports = await Promise.all(inputs.map((f) => readJUnitFile(f)));
        const merged = mergeJUnitReports(reports);
        if (output) {
          await writeJUnitFile(output, merged);
        } else {
          process.stdout.write(serializeJUnit(merged));
        }
        return 0;
      }
      case "sarif-to-junit": {
        const { inputs, output, flags } = parseIoArgs(rest, /* @__PURE__ */ new Set(["output", "fail-on"]));
        const input = inputs[0];
        if (!input) throw new Error("sarif-to-junit requires an input SARIF file");
        const rawFailOn = Object.hasOwn(flags, "fail-on") ? flags["fail-on"] : "warning";
        if (rawFailOn !== "error" && rawFailOn !== "warning" && rawFailOn !== "note") {
          throw new Error(`Invalid --fail-on value "${rawFailOn}"; expected error, warning, or note`);
        }
        const sarif = await readSarifFile(input);
        const junit = sarifToJUnit(sarif, { failOnLevel: rawFailOn });
        if (output) {
          await writeJUnitFile(output, junit);
        } else {
          process.stdout.write(serializeJUnit(junit));
        }
        return 0;
      }
      case "junit-to-sarif": {
        const { inputs, output, flags } = parseIoArgs(rest, /* @__PURE__ */ new Set(["output", "tool"]));
        const input = inputs[0];
        if (!input) throw new Error("junit-to-sarif requires an input JUnit XML file");
        if (Object.hasOwn(flags, "tool") && !flags["tool"].trim()) {
          throw new Error("Flag --tool requires a non-empty tool name");
        }
        const junit = await readJUnitFile(input);
        const sarif = junitToSarif(junit, { toolName: flags["tool"] });
        if (output) {
          await writeSarifFile(output, sarif);
        } else {
          process.stdout.write(JSON.stringify(sarif, null, 2) + "\n");
        }
        return 0;
      }
      case "annotate": {
        const { inputs } = parseIoArgs(rest, /* @__PURE__ */ new Set());
        const target = inputs[0];
        if (!target) throw new Error("annotate requires a SARIF file path");
        const sarif = await readSarifFile(target);
        const lines = sarifToGitHubAnnotations(sarif);
        if (lines.length > 0) {
          process.stdout.write(lines.join("\n") + "\n");
        }
        return 0;
      }
      default:
        throw new Error(`Unknown command "${String(cmd)}". Run with --help for usage.`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`ci-report-kit error: ${msg}
`);
    return 2;
  }
}
function normalizeArgv(args) {
  const out = [];
  for (const arg of args) {
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      out.push(arg.slice(0, eq), arg.slice(eq + 1));
    } else if (arg.startsWith("-o=")) {
      out.push("-o", arg.slice(3));
    } else {
      out.push(arg);
    }
  }
  return out;
}
function parseIoArgs(rawArgs, allowedFlags, allowedBools = /* @__PURE__ */ new Set()) {
  const args = normalizeArgv(rawArgs);
  const inputs = [];
  const flags = /* @__PURE__ */ Object.create(null);
  const bools = /* @__PURE__ */ new Set();
  let output;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-o" || arg === "--output") {
      if (!allowedFlags.has("output")) {
        throw new Error(`Unexpected flag "${arg}"`);
      }
      if (i + 1 >= args.length || !args[i + 1]) {
        throw new Error(`Flag "${arg}" requires a non-empty file path`);
      }
      output = args[++i];
    } else if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (allowedBools.has(name)) {
        bools.add(name);
      } else if (allowedFlags.has(name)) {
        if (i + 1 >= args.length) {
          throw new Error(`Flag "${arg}" requires a value`);
        }
        flags[name] = args[++i];
      } else {
        throw new Error(`Unknown or unsupported flag "${arg}"`);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag "${arg}"`);
    } else {
      inputs.push(arg);
    }
  }
  return { inputs, output, flags, bools };
}
function isDirectCliExecution(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(argv1));
  } catch {
    return metaUrl === pathToFileURL(resolve(argv1)).href;
  }
}
if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
export {
  runCli
};

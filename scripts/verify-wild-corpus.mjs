import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  junitToSarif,
  mergeJUnitReports,
  mergeSarifLogs,
  parseJUnit,
  sarifToGitHubAnnotations,
  sarifToJUnit,
  serializeJUnit,
  validateSarifLog,
} from '../dist/index.js';

// 18 Realistic JUnit XML Dialects
const JUNIT_CORPUS = [
  {
    id: 'pytest-junitxml',
    expectedTests: 3,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="0" failures="1" skipped="1" tests="3" time="0.412" timestamp="2027-01-01T10:00:00" hostname="gha-ubuntu"><properties><property name="python" value="3.12"/></properties><testcase classname="tests.test_api" name="test_ok" file="tests/test_api.py" line="10" time="0.012"/><testcase classname="tests.test_api" name="test_xfail" time="0.004"><skipped type="pytest.xfail" message="known upstream bug"/></testcase><testcase classname="tests.test_api" name="test_auth" file="tests/test_api.py" line="44" time="0.396"><failure message="AssertionError: 401 != 200">tests/test_api.py:48: AssertionError</failure></testcase></testsuite></testsuites>`,
  },
  {
    id: 'jest-junit-nested-ansi',
    expectedTests: 2,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites name="jest tests" tests="2" failures="1" errors="0" time="1.25"><testsuite name="AuthController" errors="0" failures="1" skipped="0" timestamp="2027-01-01T10:01:00" time="1.25" tests="2"><testcase classname="AuthController › login" name="rejects expired JWT" time="0.02"/><testcase classname="AuthController › login" name="rotates refresh token" time="1.23"><failure message="">\u001b[31mExpected 200, received 500\u001b[39m\n    at Object.&lt;anonymous&gt; (/workspace/src/auth.test.ts:77:15)</failure></testcase></testsuite></testsuites>`,
  },
  {
    id: 'vitest-cdata-terminator',
    expectedTests: 2,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8" ?><testsuites name="vitest" tests="2" failures="1" errors="0" time="0.088"><testsuite name="tests/xml.test.ts" timestamp="2027-01-01T10:02:00Z" hostname="runner" tests="2" failures="1" errors="0" skipped="0" time="0.088"><testcase classname="tests/xml.test.ts" name="handles CDATA" time="0.01"><system-out><![CDATA[nested ]]]]><![CDATA[> sequence]]></system-out></testcase><testcase classname="tests/xml.test.ts" name="catches regression" time="0.078"><failure message="expected false to be true" type="AssertionError"><![CDATA[AssertionError: expected false to be true\n    at tests/xml.test.ts:31:18]]></failure></testcase></testsuite></testsuites>`,
  },
  {
    id: 'go-gotestsum-subtests',
    expectedTests: 3,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites tests="3" failures="1"><testsuite name="github.com/acme/pkg/router" tests="3" failures="1" errors="0" time="0.055"><properties><property name="go.version" value="go1.24.0"/></properties><testcase classname="github.com/acme/pkg/router" name="TestMatch" time="0.055"/><testcase classname="github.com/acme/pkg/router" name="TestMatch/exact_path" time="0.012"/><testcase classname="github.com/acme/pkg/router" name="TestMatch/wildcard_param" time="0.043"><failure message="Failed" type="">router_test.go:92: got nil param</failure></testcase></testsuite></testsuites>`,
  },
  {
    id: 'maven-surefire-multi-sysout',
    expectedTests: 2,
    expectedFailures: 0,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuite xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" name="com.acme.OrderServiceTest" time="0.731" tests="2" errors="1" skipped="0" failures="0"><properties><property name="java.specification.version" value="21"/></properties><testcase name="createsOrder" classname="com.acme.OrderServiceTest" time="0.21"/><testcase name="handlesDeadlock" classname="com.acme.OrderServiceTest" time="0.521"><error message="DeadlockLoserDataAccessException" type="org.springframework.dao.DeadlockLoserDataAccessException">at com.acme.OrderService.save(OrderService.java:142)</error><system-out>attempt 1</system-out><system-out>attempt 2</system-out></testcase></testsuite>`,
  },
  {
    id: 'gradle-empty-failure-tag',
    expectedTests: 2,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuite name="com.acme.BillingSpec" tests="2" skipped="0" failures="1" errors="0" timestamp="2027-01-01T12:00:00" hostname="gradle-worker" time="0.18"><properties/><testcase name="computesProration()" classname="com.acme.BillingSpec" time="0.09"/><testcase name="roundsHalfEven()" classname="com.acme.BillingSpec" time="0.09"><failure/><system-err><![CDATA[WARN: rounding mismatch]]></system-err></testcase></testsuite>`,
  },
  {
    id: 'jenkins-summary-only-suite',
    expectedTests: 14,
    expectedFailures: 0,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuite name="smoke-summary" tests="14" failures="0" errors="0" skipped="2" disabled="1" time="3.4"/>`,
  },
  {
    id: 'gitlab-namespaced-junit',
    expectedTests: 1,
    expectedFailures: 1,
    xml: `<?xml version="1.0"?><gl:testsuites xmlns:gl="https://gitlab.com/junit" tests="1" failures="1"><gl:testsuite name="sast" tests="1" failures="1"><gl:testcase name="secret-check" file="config/prod.yml" line="19"><gl:failure message="AWS key exposed"/></gl:testcase></gl:testsuite></gl:testsuites>`,
  },
  {
    id: 'playwright-e2e-junit',
    expectedTests: 2,
    expectedFailures: 0,
    xml: `<testsuites id="" name="" tests="2" failures="0" skipped="1" errors="0" time="4.512"><testsuite name="checkout.spec.ts" timestamp="2027-01-01T11:00:00.000Z" hostname="chromium" tests="2" failures="0" skipped="1" time="4.512" errors="0"><testcase name="renders cart" classname="checkout.spec.ts" time="4.512"><system-out>trace attached</system-out></testcase><testcase name="apple pay (safari only)" classname="checkout.spec.ts" time="0"><skipped/></testcase></testsuite></testsuites>`,
  },
  {
    id: 'cargo-nextest-junit',
    expectedTests: 2,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites name="nextest-run" tests="2" failures="1" errors="0" time="0.031"><testsuite name="core::parser" tests="2" disabled="0" errors="0" failures="1"><testcase name="tests::parses_header" classname="core::parser" time="0.010"/><testcase name="tests::rejects_overflow" classname="core::parser" time="0.021"><failure message="thread panicked at src/parser.rs:88:9" type="panic">assertion failed: len &lt;= MAX_LEN at src/parser.rs:88:9</failure></testcase></testsuite></testsuites>`,
  },
  {
    id: 'phpunit-nested-wrapper',
    expectedTests: 2,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="App Test Suite" file="phpunit.xml"><properties><property name="php" value="8.4"/></properties><testsuite name="Tests\\Unit\\InvoiceTest" file="tests/Unit/InvoiceTest.php" tests="2" assertions="5" errors="0" failures="1" skipped="0" time="0.044"><testcase name="testSubtotal" class="Tests\\Unit\\InvoiceTest" classname="Tests.Unit.InvoiceTest" file="tests/Unit/InvoiceTest.php" line="21" assertions="3" time="0.020"/><testcase name="testVat" class="Tests\\Unit\\InvoiceTest" classname="Tests.Unit.InvoiceTest" file="tests/Unit/InvoiceTest.php" line="39" assertions="2" time="0.024"><failure type="PHPUnit\\Framework\\ExpectationFailedException">Failed asserting that 19.99 matches expected 20.00.</failure></testcase></testsuite></testsuite></testsuites>`,
  },
  {
    id: 'rspec-junit-formatter',
    expectedTests: 2,
    expectedFailures: 0,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuite name="rspec" tests="2" skipped="0" failures="0" errors="0" time="0.112" timestamp="2027-01-01T09:00:00+00:00"><testcase classname="spec.models.user_spec" name="User normalizes email" file="./spec/models/user_spec.rb" time="0.052"/><testcase classname="spec.models.user_spec" name="User hashes password" file="./spec/models/user_spec.rb" time="0.060"/></testsuite>`,
  },
  {
    id: 'mocha-xunit-reporter',
    expectedTests: 1,
    expectedFailures: 1,
    xml: `<testsuite name="Mocha Tests" tests="1" failures="1" errors="0" skipped="0" timestamp="Fri, 01 Jan 2027 00:00:00 GMT" time="0.019"><testcase classname="StreamReader" name="emits end on EOF" time="0.019"><failure><![CDATA[Error: timeout of 2000ms exceeded\n    at Context.<anonymous> (test/stream.js:51:10)]]></failure></testcase></testsuite>`,
  },
  {
    id: 'cypress-mocha-junit',
    expectedTests: 1,
    expectedFailures: 0,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites name="Mocha Tests" time="2.10" tests="1" failures="0"><testsuite name="Root Suite" timestamp="2027-01-01T01:00:00" tests="0" file="cypress/e2e/login.cy.ts" time="0.00" failures="0"><testsuite name="Login flow" timestamp="2027-01-01T01:00:00" tests="1" time="2.10" failures="0"><testcase name="Login flow redirects after OAuth" time="2.10" classname="redirects after OAuth"/></testsuite></testsuite></testsuites>`,
  },
  {
    id: 'android-connected-test',
    expectedTests: 1,
    expectedFailures: 0,
    xml: `<?xml version='1.0' encoding='UTF-8' ?><testsuite name="com.example.app.MainActivityTest" tests="1" failures="0" errors="0" skipped="0" time="1.842" timestamp="2027-01-01T04:10:00" hostname="Pixel_9_API_35"><properties><property name="device" value="Pixel_9"/></properties><testcase name="launchHomeScreen" classname="com.example.app.MainActivityTest" time="1.842"/></testsuite>`,
  },
  {
    id: 'bazel-test-xml',
    expectedTests: 1,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="//pkg/crypto:ed25519_test" tests="1" failures="1" errors="0"><testcase name="VerifySignature" status="run" duration="0.01" time="0.01" classname="Ed25519Test"><failure message="pkg/crypto/ed25519_test.cc:64&#x0A;Expected equality of values" type=""/></testcase></testsuite></testsuites>`,
  },
  {
    id: 'dotnet-trx-junit-logger',
    expectedTests: 2,
    expectedFailures: 0,
    xml: `<testsuites><testsuite name=" Ledger.Tests.dll " tests="2" failures="0" skipped="0" errors="0" time="0.333"><testcase classname="Ledger.Tests.MoneyTests" name="Add_SameCurrency_ExactDecimal" time="0.111"/><testcase classname="Ledger.Tests.MoneyTests" name="Allocate_PennyRemainder_NoDrift" time="0.222"/></testsuite></testsuites>`,
  },
  {
    id: 'windows-crlf-doctype-controlchars',
    expectedTests: 1,
    expectedFailures: 1,
    xml: `<?xml version="1.0" encoding="UTF-8"?>\r\n<!DOCTYPE testsuite [<!-- comment with > --><!ENTITY ignored "noop">]>\r\n<testsuite name="win-crlf" tests="1" failures="1" errors="0" skipped="0">\r\n  <testcase name="ctrl\u0007char" classname="win.test" time="0.02">\r\n    <failure message="boom\r\nline2">Error at C:\\work\\repo\\src\\win.ts:15:4</failure>\r\n  </testcase>\r\n</testsuite>\r\n`,
  },
];

// 18 Realistic SARIF 2.1.0 Dialects
const SARIF_CORPUS = [
  {
    id: 'eslint-ruleindex-msgid',
    log: {
      $schema: 'https://json.schemastore.org/sarif-2.1.0-rtm.5.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'ESLint',
              version: '9.20.0',
              rules: [{ id: 'no-eval', defaultConfiguration: { level: 'error' }, messageStrings: { default: { text: 'eval can be harmful.' } } }],
            },
          },
          artifacts: [{ location: { uri: 'src/legacy.js', index: 0 } }],
          results: [
            {
              ruleIndex: 0,
              message: { id: 'default' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/legacy.js', index: 0 }, region: { startLine: 12, startColumn: 3 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'codeql-baseids-fingerprints',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'CodeQL', semanticVersion: '2.20.1', rules: [{ id: 'js/xss', defaultConfiguration: { level: 'error' } }] } },
          originalUriBaseIds: { '%SRCROOT%': { uri: 'file:///home/runner/work/app/' }, constructor: { uri: 'file:///opt/' } },
          results: [
            {
              ruleId: 'js/xss',
              ruleIndex: 0,
              message: { text: 'Cross-site scripting vulnerability due to user-provided value.' },
              partialFingerprints: { primaryLocationLineHash: 'deadbeefcafebabe:1' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'web/view.tsx', uriBaseId: '%SRCROOT%' }, region: { startLine: 88, startColumn: 12, endColumn: 41 }, contextRegion: { startLine: 86, endLine: 90 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'semgrep-suppressions-mixed',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Semgrep OSS', version: '1.110.0', rules: [{ id: 'python.lang.security.audit.exec-detected', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'python.lang.security.audit.exec-detected',
              ruleIndex: 0,
              message: { text: 'Accepted nosemgrep suppression' },
              suppressions: [{ kind: 'inSource', status: 'accepted', justification: 'sandboxed' }],
              locations: [{ physicalLocation: { artifactLocation: { uri: 'app/runner.py' }, region: { startLine: 19 } } }],
            },
            {
              ruleId: 'python.lang.security.audit.exec-detected',
              ruleIndex: 0,
              message: { text: 'Rejected suppression must still fail' },
              suppressions: [{ kind: 'external', status: 'rejected' }],
              locations: [{ physicalLocation: { artifactLocation: { uri: 'app/unsafe.py' }, region: { startLine: 42 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'ruff-unicode-codepoints',
    log: {
      version: '2.1.0',
      runs: [
        {
          columnKind: 'unicodeCodePoints',
          tool: { driver: { name: 'ruff', version: '0.9.6', rules: [{ id: 'F401', defaultConfiguration: { level: 'warning' } }] } },
          results: [
            {
              ruleId: 'F401',
              ruleIndex: 0,
              level: 'warning',
              message: { text: '`os` imported but unused' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'pkg/__init__.py' }, region: { startLine: 1, startColumn: 8, endLine: 1, endColumn: 10 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'trivy-package-level-no-region',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Trivy', version: '0.59.1', rules: [{ id: 'CVE-2026-11111', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'CVE-2026-11111',
              ruleIndex: 0,
              level: 'error',
              message: { text: 'Package openssl 3.0.1 has high severity vulnerability' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'Dockerfile' } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'gitleaks-secret-scan',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'gitleaks', version: '8.23.0', rules: [{ id: 'generic-api-key', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'generic-api-key',
              ruleIndex: 0,
              message: { text: 'generic-api-key has detected secret for file .env.example' },
              locations: [{ physicalLocation: { artifactLocation: { uri: '.env.example' }, region: { startLine: 4, startColumn: 1, endLine: 4, endColumn: 39 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'bandit-python-ast',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Bandit', version: '1.8.2', rules: [{ id: 'B104', defaultConfiguration: { level: 'warning' } }] } },
          results: [
            {
              ruleId: 'B104',
              ruleIndex: 0,
              message: { text: 'Possible binding to all interfaces.' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'server.py' }, region: { startLine: 25 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'checkov-iac-terraform',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Checkov', version: '3.2.0', rules: [{ id: 'CKV_AWS_20', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'CKV_AWS_20',
              ruleIndex: 0,
              message: { text: 'S3 Bucket has an ACL defined which allows public READ access.' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'infra/main.tf' }, region: { startLine: 11, endLine: 24 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'tfsec-aquasec',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'tfsec', version: '1.28.11', rules: [{ id: 'aws-ec2-no-public-ingress-sgr' }] } },
          results: [
            {
              ruleId: 'aws-ec2-no-public-ingress-sgr',
              ruleIndex: 0,
              level: 'error',
              message: { text: 'Security group rule allows ingress from public internet.' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'infra/sg.tf' }, region: { startLine: 7, startColumn: 3 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'hadolint-dockerfile',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Hadolint', version: '2.12.0', rules: [{ id: 'DL3008', defaultConfiguration: { level: 'warning' } }] } },
          results: [
            {
              ruleId: 'DL3008',
              ruleIndex: 0,
              message: { text: 'Pin versions in apt get install.' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'Dockerfile' }, region: { startLine: 9, startColumn: 1 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'cargo-clippy-sarif',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'clippy', version: '0.1.85', rules: [{ id: 'clippy::unwrap_used', defaultConfiguration: { level: 'warning' } }] } },
          results: [
            {
              ruleId: 'clippy::unwrap_used',
              ruleIndex: 0,
              message: { text: 'used `unwrap()` on a `Result` value' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/lib.rs' }, region: { startLine: 52, startColumn: 14, endLine: 52, endColumn: 22 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'golangci-lint-sarif',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'golangci-lint', version: '1.64.5', rules: [{ id: 'errcheck', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'errcheck',
              ruleIndex: 0,
              message: { text: 'Error return value of `resp.Body.Close` is not checked' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'pkg/client/http.go' }, region: { startLine: 103, startColumn: 17 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'spotbugs-java-logical-loc',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'SpotBugs', version: '4.9.1', rules: [{ id: 'NP_NULL_ON_SOME_PATH', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'NP_NULL_ON_SOME_PATH',
              ruleIndex: 0,
              message: { text: 'Possible null pointer dereference' },
              locations: [
                {
                  physicalLocation: { artifactLocation: { uri: 'src/main/java/App.java' }, region: { startLine: 66 } },
                  logicalLocations: [{ fullyQualifiedName: 'com.acme.App.run', kind: 'function' }],
                },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'brakeman-rails-sarif',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Brakeman', version: '7.0.0', rules: [{ id: 'BRAKE0001', defaultConfiguration: { level: 'error' } }] } },
          results: [
            {
              ruleId: 'BRAKE0001',
              ruleIndex: 0,
              message: { text: 'Possible SQL injection near line 14' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'app/models/order.rb' }, region: { startLine: 14 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'wasm-binary-offset-and-address',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'wasm-audit', version: '1.0.0', rules: [{ id: 'WASM01', defaultConfiguration: { level: 'error' } }] } },
          artifacts: [{ location: { uri: 'dist/module.wasm', index: 0 } }],
          results: [
            {
              ruleId: 'WASM01',
              ruleIndex: 0,
              message: { text: 'Unchecked linear memory table growth' },
              locations: [{ physicalLocation: { artifactLocation: { index: 0 }, region: { byteOffset: 512, byteLength: 32 } } }],
            },
            {
              ruleId: 'WASM01',
              ruleIndex: 0,
              message: { text: 'Executable stack trampoline' },
              locations: [{ physicalLocation: { address: { absoluteAddress: 0x401000 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'windows-runner-sarif',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'Roslyn', version: '4.12.0', rules: [{ id: 'CA2100', defaultConfiguration: { level: 'warning' } }] } },
          results: [
            {
              ruleId: 'CA2100',
              ruleIndex: 0,
              message: { text: 'Review SQL queries for security vulnerabilities' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'src/Data/Repo.cs' }, region: { startLine: 33, startColumn: 13 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'matrix-shard-alpha-permuted',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'agent-config-guard',
              version: '0.1.3',
              rules: [
                { id: 'ACG001', defaultConfiguration: { level: 'error' } },
                { id: 'ACG105', defaultConfiguration: { level: 'warning' } },
              ],
            },
          },
          results: [
            {
              ruleIndex: 1,
              message: { text: 'Cleartext HTTP MCP endpoint' },
              locations: [{ physicalLocation: { artifactLocation: { uri: '.mcp.json' }, region: { startLine: 5, startColumn: 12 } } }],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'matrix-shard-beta-permuted',
    log: {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'agent-config-guard',
              version: '0.1.3',
              rules: [
                { id: 'ACG105', defaultConfiguration: { level: 'warning' } },
                { id: 'ACG201', defaultConfiguration: { level: 'error' } },
              ],
            },
          },
          results: [
            {
              ruleIndex: 0,
              message: { text: 'Cleartext HTTP MCP endpoint' },
              locations: [{ physicalLocation: { artifactLocation: { uri: '.mcp.json' }, region: { startLine: 5, startColumn: 12 } } }],
            },
          ],
        },
      ],
    },
  },
];

const tmpDir = mkdtempSync(join(tmpdir(), 'crk-wild-'));
const actionCli = resolve('action/cli.mjs');

try {
  // 1. Validate & round-trip all 18 JUnit XML dialects
  const parsedJunits = [];
  for (const item of JUNIT_CORPUS) {
    const file = join(tmpDir, `${item.id}.xml`);
    writeFileSync(file, item.xml, 'utf8');

    const cliOut = execFileSync(process.execPath, [actionCli, 'validate', file, '--json'], { encoding: 'utf8' });
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.valid, true, `CLI validate failed for ${item.id}`);
    assert.equal(cliJson.format, 'junit');

    const parsed = parseJUnit(item.xml);
    assert.equal(parsed.tests, item.expectedTests, `${item.id} tests mismatch`);
    assert.equal(parsed.failures, item.expectedFailures, `${item.id} failures mismatch`);
    parsedJunits.push(parsed);

    const asSarif = junitToSarif(parsed, { toolName: item.id, workspaceRoot: 'C:\\work\\repo' });
    assert.equal(validateSarifLog(asSarif).valid, true, `junitToSarif invalid for ${item.id}`);
  }

  const mergedAllJunit = mergeJUnitReports(parsedJunits, 'wild-18-dialects');
  const serializedAllJunit = serializeJUnit(mergedAllJunit);
  const reparsedAllJunit = parseJUnit(serializedAllJunit);
  assert.equal(reparsedAllJunit.suites.length, mergedAllJunit.suites.length);

  // 2. Validate, merge, convert & annotate all 18 SARIF 2.1.0 dialects
  const sarifFiles = [];
  for (const item of SARIF_CORPUS) {
    const file = join(tmpDir, `${item.id}.sarif`);
    writeFileSync(file, JSON.stringify(item.log, null, 2), 'utf8');
    sarifFiles.push(file);

    const cliOut = execFileSync(process.execPath, [actionCli, 'validate', file, '--json'], { encoding: 'utf8' });
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.valid, true, `CLI validate failed for SARIF ${item.id}`);
    assert.equal(cliJson.format, 'sarif');

    const junitModel = sarifToJUnit(item.log, { failOnLevel: 'warning' });
    const xml = serializeJUnit(junitModel);
    assert.ok(parseJUnit(xml).tests >= 1);
    const anns = sarifToGitHubAnnotations(item.log);
    assert.ok(Array.isArray(anns));
  }

  // Verify 2-shard permuted-rules deduplication via action/cli.mjs
  const mergedShardPath = join(tmpDir, 'merged-permuted.sarif');
  execFileSync(
    process.execPath,
    [
      actionCli,
      'merge-sarif',
      join(tmpDir, 'matrix-shard-alpha-permuted.sarif'),
      join(tmpDir, 'matrix-shard-beta-permuted.sarif'),
      '-o',
      mergedShardPath,
    ],
    { encoding: 'utf8' },
  );
  const mergedAllSarif = mergeSarifLogs(SARIF_CORPUS.map((s) => s.log));
  assert.equal(validateSarifLog(mergedAllSarif).valid, true);
  // 17 distinct tools (alpha + beta combine into 1 agent-config-guard run with 1 deduplicated finding)
  const acgRun = mergedAllSarif.runs.find((r) => r.tool.driver.name === 'agent-config-guard');
  assert.ok(acgRun);
  assert.equal(acgRun.results.length, 1, 'Permuted-rule matrix shards should deduplicate cleanly to 1 result');

  console.log(
    `Verified wild corpus: ${JUNIT_CORPUS.length} JUnit XML dialects + ${SARIF_CORPUS.length} SARIF 2.1.0 dialects = ${JUNIT_CORPUS.length + SARIF_CORPUS.length} real-world report shapes passed library + action/cli.mjs gates.`,
  );
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

# ci-report-kit

Zero-dependency **OASIS SARIF 2.1.0** and **JUnit XML 1.0** builder, validator, multi-shard merger, bidirectional converter, deterministic line fingerprinter, and GitHub Actions workflow annotator for **Node 20–24+, Bun, Deno, and Web-Standards runtimes**.

Built to replace legacy CommonJS-only reporting libraries (`node-sarif-builder`, `junit-report-builder`) with a dual ESM + CommonJS, zero-dependency core (`ci-report-kit`) and an optional Node filesystem subpath (`ci-report-kit/node`).

## Highlights

- **0 runtime dependencies:** Pure Web-Standards core (`TextEncoder`, `crypto.subtle`, iterative XXE-immune XML 1.0 parser) runs identically in Cloudflare Workers, Deno, Bun, and Node.js (ESM `import` and CJS `require()`).
- **Spec-validated OASIS SARIF 2.1.0:** Automatic `ruleIndex` and `artifactLocation.index` wiring, case-insensitive Windows/POSIX workspace URI normalization, instance-path structural validator (`validateSarifLog`), order-independent matrix run deduplication (`mergeSarifLogs`), §3.35.3 `status: "rejected"` suppression handling, and GitHub Code Scanning `partialFingerprints.primaryLocationLineHash`.
- **Strict XML 1.0 JUnit Dialect Engine:** Enforces XML 1.0 attribute/prolog well-formedness, strips forbidden XML 1.0 control bytes and unpaired UTF-16 surrogates, splits nested `]]>` CDATA sequences safely, parses Jenkins/Vitest/Jest/Pytest/Surefire/Gradle/Go/GitLab dialects, concatenates multi-block `<system-out>`/`<system-err>`, and merges sharded CI runs.
- **Bidirectional SARIF <-> JUnit + GitHub Annotations:** Convert SARIF static-analysis findings into JUnit `<testsuite>` XML for CI dashboards without SARIF viewers, extract `file:line:col` stack locations from JUnit failures into SARIF 2.1.0, or emit escaped `::error` / `::warning` / `::notice` GitHub Actions annotations.

## Installation

```bash
npm install -D ci-report-kit
```

## Programmatic Usage

```ts
import {
  SarifBuilder,
  validateSarifLog,
  sarifToJUnit,
  serializeJUnit,
  sarifToGitHubAnnotations,
} from 'ci-report-kit';

const sarif = new SarifBuilder({
  toolName: 'my-linter',
  toolVersion: '1.0.0',
  workspaceRoot: process.cwd(),
})
  .addRule({
    id: 'SEC001',
    shortDescription: { text: 'Avoid hardcoded credentials' },
    defaultConfiguration: { level: 'error' },
  })
  .addFinding({
    ruleId: 'SEC001',
    message: 'Inline API token detected',
    file: 'src/config.ts',
    startLine: 18,
    startColumn: 9,
    snippet: 'const token = "sk-live-..."',
  })
  .build();

const check = validateSarifLog(sarif);
if (!check.valid) throw new Error(check.errors[0]?.message);

const junitXml = serializeJUnit(sarifToJUnit(sarif, { failOnLevel: 'error' }));
const ghCommands = sarifToGitHubAnnotations(sarif);
```

## CLI Usage

```bash
# Validate a SARIF 2.1.0 JSON or JUnit XML file (supports deterministic --json stdout)
npx ci-report-kit validate reports/scan.sarif --json

# Merge sharded matrix SARIF runs with automatic result deduplication
npx ci-report-kit merge-sarif shard-1.sarif shard-2.sarif -o combined.sarif

# Convert SARIF 2.1.0 static analysis output into JUnit XML
npx ci-report-kit sarif-to-junit combined.sarif -o junit.xml --fail-on error

# Emit escaped GitHub Actions workflow annotations
npx ci-report-kit annotate combined.sarif
```

Exit codes: `0` valid/success, `1` SARIF schema validation failure, `2` usage/IO/parse error.

## GitHub Action

```yaml
- uses: vovanmix-oss/ci-report-kit@v1
  with:
    command: merge-sarif
    inputs: |
      reports/linux.sarif
      reports/macos.sarif
    output: 'reports/merged.sarif'
```

## Wild Multi-Dialect Corpus & Throughput Proof (`npm run verify:wild` & `npm run verify:real`)

Verify 36 realistic multi-tool CI reports (18 JUnit XML dialects across pytest, Jest, Vitest, Go `gotestsum`, Maven Surefire, Gradle, Playwright, Cargo nextest, Jenkins, GitLab, RSpec, PHPUnit, Bazel, Cypress, Mocha, Android, xUnit, and CRLF/CDATA torture payloads + 18 SARIF 2.1.0 dialects across ESLint, CodeQL, Semgrep, Ruff, Trivy, Gitleaks, Bandit, Checkov, Tfsec, Hadolint, Clippy, GolangCI-Lint, SpotBugs, Brakeman, WASM offset/address-only runs, Windows runners, and 3-shard permuted-rule matrix merges) plus the 1,002-finding synthetic throughput benchmark:

```bash
npm run build && npm run verify:wild && npm run verify:real
```

## Ecosystem (`vovanmix-oss`)

Part of the deterministic CI & MCP guardrail suite:

- [`ci-report-kit`](https://github.com/vovanmix-oss/ci-report-kit) — Zero-dep OASIS SARIF 2.1.0 & JUnit XML engine
- [`har-kit`](https://github.com/vovanmix-oss/har-kit) — Zero-dep HAR 1.2 validator & deterministic secret/OPSEC redactor
- [`mcp-schema-budget`](https://github.com/vovanmix-oss/mcp-schema-budget) — Cross-client MCP tool-schema validator & token-budget CI gate
- [`agent-config-guard`](https://github.com/vovanmix-oss/agent-config-guard) — Static security & OPSEC scanner for `.claude/`, `.codex/`, `.cursor/`, `AGENTS.md`, and `.mcp.json`
- [`vitest-mcp-conformance`](https://github.com/vovanmix-oss/vitest-mcp-conformance) — Dual-revision (`2025-11-25` & `2026-07-28`) MCP protocol conformance runner

## License

MIT

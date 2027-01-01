# ci-report-kit

Zero-dependency **OASIS SARIF 2.1.0** and **JUnit XML 1.0** builder, validator, multi-shard merger, bidirectional converter, deterministic line fingerprinter, and GitHub Actions workflow annotator for **Node 20–24+, Bun, Deno, and Web-Standards runtimes**.

Built to replace legacy CommonJS-only reporting libraries (`node-sarif-builder`, `junit-report-builder`) with a strict ESM, zero-dependency core (`ci-report-kit`) and an optional Node filesystem subpath (`ci-report-kit/node`).

## Highlights

- **0 runtime dependencies:** Pure Web-Standards core (`TextEncoder`, `crypto.subtle`, iterative XXE-immune XML 1.0 parser) runs identically in Cloudflare Workers, Deno, Bun, and Node.js.
- **Spec-validated OASIS SARIF 2.1.0:** Automatic `ruleIndex` and `artifactLocation.index` wiring, workspace path normalization, instance-path structural validator (`validateSarifLog`), matrix run deduplication (`mergeSarifLogs`), and GitHub Code Scanning `partialFingerprints.primaryLocationLineHash`.
- **Strict XML 1.0 JUnit Dialect Engine:** Strips forbidden XML 1.0 control bytes and unpaired UTF-16 surrogates, splits nested `]]>` CDATA sequences safely, parses Jenkins/Vitest/Pytest/Surefire/GitLab dialects, and merges sharded CI runs.
- **Bidirectional SARIF <-> JUnit + GitHub Annotations:** Convert SARIF static-analysis findings into JUnit `<testsuite>` XML for CI dashboards without SARIF viewers, extract `file:line:col` stack locations from JUnit failures into SARIF 2.1.0, or emit escaped `::error` / `::warning` GitHub Actions annotations.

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
# Validate a SARIF 2.1.0 JSON or JUnit XML file
npx ci-report-kit validate reports/scan.sarif

# Merge sharded matrix SARIF runs with automatic result deduplication
npx ci-report-kit merge-sarif shard-1.sarif shard-2.sarif -o combined.sarif

# Convert SARIF 2.1.0 static analysis output into JUnit XML
npx ci-report-kit sarif-to-junit combined.sarif -o junit.xml --fail-on error

# Emit escaped GitHub Actions workflow annotations
npx ci-report-kit annotate combined.sarif
```

## GitHub Action

```yaml
- uses: vovanmix-oss/ci-report-kit@v1
  with:
    command: merge-sarif
    inputs: 'reports/linux.sarif reports/macos.sarif'
    output: 'reports/merged.sarif'
```

## Real-World Corpus & Benchmark Proof (`npm run verify:real`)

Reproduce multi-shard CodeQL/ESLint SARIF 2.1.0 deduplication, spec validation, and bidirectional SARIF <-> JUnit XML 1.0 round-trip throughput (1,000+ findings) in one command:

```bash
npm run build && npm run verify:real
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

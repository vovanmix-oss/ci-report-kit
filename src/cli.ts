#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { junitToSarif, sarifToJUnit } from './convert.js';
import { mergeJUnitReports, parseJUnit, serializeJUnit } from './junit.js';
import { readJUnitFile, readSarifFile, writeJUnitFile, writeSarifFile } from './node.js';
import { mergeSarifLogs, sarifToGitHubAnnotations, validateSarifLog } from './sarif.js';

const HELP = `ci-report-kit — Zero-dependency OASIS SARIF 2.1.0 & JUnit XML toolkit

Usage:
  ci-report-kit validate <file.sarif|file.xml>
  ci-report-kit merge-sarif <input1.sarif> <input2.sarif> [...] -o <out.sarif>
  ci-report-kit merge-junit <input1.xml> <input2.xml> [...] -o <out.xml>
  ci-report-kit sarif-to-junit <input.sarif> [-o <out.xml>] [--fail-on error|warning|note]
  ci-report-kit junit-to-sarif <input.xml> [-o <out.sarif>] [--tool <name>]
  ci-report-kit annotate <input.sarif>
`;

export async function runCli(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  try {
    switch (cmd) {
      case 'validate': {
        const target = rest[0];
        if (!target) throw new Error('validate requires a file path');
        const raw = await readFile(target, 'utf8');
        if (raw.trimStart().startsWith('<')) {
          const parsed = parseJUnit(raw);
          process.stdout.write(
            `Valid JUnit XML: ${parsed.suites.length} suite(s), ${parsed.tests} test(s), ${parsed.failures} failure(s), ${parsed.errors} error(s)\n`,
          );
          return 0;
        }
        const json: unknown = JSON.parse(raw);
        const res = validateSarifLog(json);
        if (!res.valid) {
          for (const err of res.errors) {
            process.stderr.write(`ERROR ${err.instancePath || '/'}: ${err.message}\n`);
          }
          return 1;
        }
        process.stdout.write('Valid OASIS SARIF 2.1.0 log\n');
        return 0;
      }

      case 'merge-sarif': {
        const { inputs, output } = parseIoArgs(rest);
        if (inputs.length === 0) throw new Error('merge-sarif requires at least one input file');
        const logs = await Promise.all(inputs.map((f) => readSarifFile(f)));
        const merged = mergeSarifLogs(logs);
        if (output) {
          await writeSarifFile(output, merged);
        } else {
          process.stdout.write(JSON.stringify(merged, null, 2) + '\n');
        }
        return 0;
      }

      case 'merge-junit': {
        const { inputs, output } = parseIoArgs(rest);
        if (inputs.length === 0) throw new Error('merge-junit requires at least one input file');
        const reports = await Promise.all(inputs.map((f) => readJUnitFile(f)));
        const merged = mergeJUnitReports(reports);
        if (output) {
          await writeJUnitFile(output, merged);
        } else {
          process.stdout.write(serializeJUnit(merged));
        }
        return 0;
      }

      case 'sarif-to-junit': {
        const { inputs, output, flags } = parseIoArgs(rest);
        const input = inputs[0];
        if (!input) throw new Error('sarif-to-junit requires an input SARIF file');
        const rawFailOn = flags['fail-on'] ?? 'warning';
        if (rawFailOn !== 'error' && rawFailOn !== 'warning' && rawFailOn !== 'note') {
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

      case 'junit-to-sarif': {
        const { inputs, output, flags } = parseIoArgs(rest);
        const input = inputs[0];
        if (!input) throw new Error('junit-to-sarif requires an input JUnit XML file');
        const junit = await readJUnitFile(input);
        const sarif = junitToSarif(junit, { toolName: flags['tool'] });
        if (output) {
          await writeSarifFile(output, sarif);
        } else {
          process.stdout.write(JSON.stringify(sarif, null, 2) + '\n');
        }
        return 0;
      }

      case 'annotate': {
        const target = rest[0];
        if (!target) throw new Error('annotate requires a SARIF file path');
        const sarif = await readSarifFile(target);
        const lines = sarifToGitHubAnnotations(sarif);
        if (lines.length > 0) {
          process.stdout.write(lines.join('\n') + '\n');
        }
        return 0;
      }

      default:
        throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`ci-report-kit error: ${msg}\n`);
    return 1;
  }
}

function parseIoArgs(args: string[]): {
  inputs: string[];
  output?: string;
  flags: Record<string, string>;
} {
  const inputs: string[] = [];
  const flags: Record<string, string> = {};
  let output: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if ((arg === '-o' || arg === '--output') && args[i + 1]) {
      output = args[++i];
    } else if (arg.startsWith('--') && args[i + 1] && !args[i + 1]!.startsWith('-')) {
      flags[arg.slice(2)] = args[++i]!;
    } else if (!arg.startsWith('-')) {
      inputs.push(arg);
    }
  }
  return { inputs, output, flags };
}

function isDirectCliExecution(metaUrl: string, argv1: string | undefined): boolean {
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

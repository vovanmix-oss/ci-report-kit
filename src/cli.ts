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
  ci-report-kit validate <file.sarif|file.xml> [--json]
  ci-report-kit merge-sarif <input1.sarif> <input2.sarif> [...] [-o <out.sarif>]
  ci-report-kit merge-junit <input1.xml> <input2.xml> [...] [-o <out.xml>]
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
        const { inputs, bools } = parseIoArgs(rest, new Set(), new Set(['json']));
        const asJson = bools.has('json');
        if (inputs.length === 0) {
          return emitValidateFailure(asJson, 'unknown', 'validate requires a file path', 2);
        }
        if (inputs.length > 1) {
          return emitValidateFailure(
            asJson,
            'unknown',
            `validate accepts exactly 1 input file, received ${inputs.length}`,
            2,
          );
        }
        const target = inputs[0]!;
        let raw: string;
        try {
          raw = await readFile(target, 'utf8');
        } catch (ioErr) {
          const msg = ioErr instanceof Error ? ioErr.message : String(ioErr);
          return emitValidateFailure(asJson, 'unknown', msg, 2);
        }

        const looksXml = raw.trimStart().startsWith('<') || /\.xml$/i.test(target);
        if (raw.trimStart().startsWith('<')) {
          try {
            const parsed = parseJUnit(raw);
            if (asJson) {
              process.stdout.write(
                JSON.stringify(
                  {
                    valid: true,
                    format: 'junit',
                    summary: {
                      suites: parsed.suites.length,
                      tests: parsed.tests,
                      failures: parsed.failures,
                      errors: parsed.errors,
                      skipped: parsed.skipped,
                    },
                    errors: [],
                  },
                  null,
                  2,
                ) + '\n',
              );
            } else {
              process.stdout.write(
                `Valid JUnit XML: ${parsed.suites.length} suite(s), ${parsed.tests} test(s), ${parsed.failures} failure(s), ${parsed.errors} error(s)\n`,
              );
            }
            return 0;
          } catch (xmlErr) {
            const msg = xmlErr instanceof Error ? xmlErr.message : String(xmlErr);
            return emitValidateFailure(asJson, 'junit', msg, 2);
          }
        }

        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch (parseErr) {
          const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          return emitValidateFailure(asJson, looksXml ? 'junit' : 'sarif', msg, 2);
        }

        const res = validateSarifLog(json);
        if (!res.valid) {
          if (asJson) {
            process.stdout.write(
              JSON.stringify({ valid: false, format: 'sarif', errors: res.errors }, null, 2) + '\n',
            );
          } else {
            for (const err of res.errors) {
              process.stderr.write(`ERROR ${err.instancePath || '/'}: ${err.message}\n`);
            }
          }
          return 1;
        }
        if (asJson) {
          process.stdout.write(JSON.stringify({ valid: true, format: 'sarif', errors: [] }, null, 2) + '\n');
        } else {
          process.stdout.write('Valid OASIS SARIF 2.1.0 log\n');
        }
        return 0;
      }

      case 'merge-sarif': {
        const { inputs, output } = parseIoArgs(rest, new Set(['output']));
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
        const { inputs, output } = parseIoArgs(rest, new Set(['output']));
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
        const { inputs, output, flags } = parseIoArgs(rest, new Set(['output', 'fail-on']));
        if (inputs.length === 0) throw new Error('sarif-to-junit requires an input SARIF file');
        if (inputs.length > 1) {
          throw new Error(`sarif-to-junit accepts exactly 1 input SARIF file, received ${inputs.length}`);
        }
        const input = inputs[0]!;
        const rawFailOn = Object.hasOwn(flags, 'fail-on') ? flags['fail-on']! : 'warning';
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
        const { inputs, output, flags } = parseIoArgs(rest, new Set(['output', 'tool']));
        if (inputs.length === 0) throw new Error('junit-to-sarif requires an input JUnit XML file');
        if (inputs.length > 1) {
          throw new Error(`junit-to-sarif accepts exactly 1 input JUnit XML file, received ${inputs.length}`);
        }
        const input = inputs[0]!;
        if (Object.hasOwn(flags, 'tool') && !flags['tool']!.trim()) {
          throw new Error('Flag --tool requires a non-empty tool name');
        }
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
        const { inputs } = parseIoArgs(rest, new Set());
        if (inputs.length === 0) throw new Error('annotate requires a SARIF file path');
        if (inputs.length > 1) {
          throw new Error(`annotate accepts exactly 1 input SARIF file, received ${inputs.length}`);
        }
        const target = inputs[0]!;
        const sarif = await readSarifFile(target);
        const lines = sarifToGitHubAnnotations(sarif);
        if (lines.length > 0) {
          process.stdout.write(lines.join('\n') + '\n');
        }
        return 0;
      }

      default:
        throw new Error(`Unknown command "${String(cmd)}". Run with --help for usage.`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cmd === 'validate' && rest.includes('--json')) {
      process.stdout.write(
        JSON.stringify({ valid: false, format: 'unknown', errors: [{ instancePath: '', message: msg }] }, null, 2) +
          '\n',
      );
      return 2;
    }
    process.stderr.write(`ci-report-kit error: ${msg}\n`);
    return 2;
  }
}

function emitValidateFailure(
  asJson: boolean,
  format: 'junit' | 'sarif' | 'unknown',
  message: string,
  exitCode: number,
): number {
  if (asJson) {
    process.stdout.write(
      JSON.stringify({ valid: false, format, errors: [{ instancePath: '', message }] }, null, 2) + '\n',
    );
  } else {
    process.stderr.write(`ci-report-kit error: ${message}\n`);
  }
  return exitCode;
}

function normalizeArgv(args: readonly string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      out.push(arg.slice(0, eq), arg.slice(eq + 1));
    } else if (arg.startsWith('-o=')) {
      out.push('-o', arg.slice(3));
    } else {
      out.push(arg);
    }
  }
  return out;
}

function parseIoArgs(
  rawArgs: readonly string[],
  allowedFlags: ReadonlySet<string>,
  allowedBools: ReadonlySet<string> = new Set(),
): {
  inputs: string[];
  output?: string;
  flags: Record<string, string>;
  bools: Set<string>;
} {
  const args = normalizeArgv(rawArgs);
  const inputs: string[] = [];
  const flags = Object.create(null) as Record<string, string>;
  const bools = new Set<string>();
  let output: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-o' || arg === '--output') {
      if (!allowedFlags.has('output')) {
        throw new Error(`Unexpected flag "${arg}"`);
      }
      if (output !== undefined) {
        throw new Error('Duplicate output flag (-o / --output)');
      }
      if (i + 1 >= args.length || !args[i + 1]!) {
        throw new Error(`Flag "${arg}" requires a non-empty file path`);
      }
      output = args[++i]!;
    } else if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (allowedBools.has(name)) {
        bools.add(name);
      } else if (allowedFlags.has(name)) {
        if (i + 1 >= args.length) {
          throw new Error(`Flag "${arg}" requires a value`);
        }
        flags[name] = args[++i]!;
      } else {
        throw new Error(`Unknown or unsupported flag "${arg}"`);
      }
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}"`);
    } else {
      inputs.push(arg);
    }
  }
  return { inputs, output, flags, bools };
}

/* v8 ignore next 14 */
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

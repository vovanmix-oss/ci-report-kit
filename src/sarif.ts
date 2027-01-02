import { computeLineFingerprint, normalizeArtifactUri } from './fingerprint.js';
import type {
  SarifArtifact,
  SarifArtifactLocation,
  SarifFix,
  SarifInvocation,
  SarifKind,
  SarifLevel,
  SarifLog,
  SarifReportingDescriptor,
  SarifResult,
  SarifRun,
  SarifSuppression,
  SarifValidationResult,
  ValidationIssue,
} from './types.js';

export const SARIF_SCHEMA_URL =
  'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json';

const VALID_LEVELS = new Set<string>(['error', 'warning', 'note', 'none']);
const VALID_KINDS = new Set<string>(['notApplicable', 'pass', 'fail', 'review', 'open', 'informational']);
const VALID_COLUMN_KINDS = new Set<string>(['utf16CodeUnits', 'unicodeCodePoints']);

/**
 * Per OASIS SARIF 2.1.0 §3.35.3, a suppression entry with `status: "rejected"`
 * does not suppress the finding. Any accepted, underReview, or status-omitted
 * suppression actively suppresses the result.
 */
export function isActivelySuppressed(res: SarifResult): boolean {
  if (!res.suppressions || res.suppressions.length === 0) return false;
  return res.suppressions.some((s) => s.status !== 'rejected');
}

export interface SarifBuilderOptions {
  toolName: string;
  toolVersion?: string;
  informationUri?: string;
  organization?: string;
  automationId?: string;
  workspaceRoot?: string;
}

export interface AddFindingInput {
  ruleId: string;
  message: string;
  markdownMessage?: string;
  level?: SarifLevel;
  kind?: SarifKind;
  file?: string;
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
  snippet?: string;
  lineContentForFingerprint?: string;
  partialFingerprints?: Record<string, string>;
  fixes?: SarifFix[];
  suppressions?: SarifSuppression[];
  properties?: Record<string, unknown>;
}

/**
 * Fluent builder for OASIS SARIF 2.1.0 logs with automatic rule indexing,
 * workspace URI normalization, and GitHub Code Scanning partial fingerprints.
 */
export class SarifBuilder {
  private readonly opts: SarifBuilderOptions;
  private readonly rulesMap = new Map<string, { index: number; descriptor: SarifReportingDescriptor }>();
  private readonly artifactsMap = new Map<string, { index: number; artifact: SarifArtifact }>();
  private readonly results: SarifResult[] = [];
  private readonly invocations: SarifInvocation[] = [];

  constructor(options: SarifBuilderOptions) {
    if (!options.toolName || options.toolName.trim().length === 0) {
      throw new Error('SarifBuilder requires a non-empty toolName');
    }
    this.opts = options;
  }

  addRule(descriptor: SarifReportingDescriptor): this {
    const existing = this.rulesMap.get(descriptor.id);
    if (existing) {
      existing.descriptor = { ...existing.descriptor, ...descriptor };
      return this;
    }
    this.rulesMap.set(descriptor.id, {
      index: this.rulesMap.size,
      descriptor: { ...descriptor },
    });
    return this;
  }

  addArtifact(uri: string, metadata?: Omit<SarifArtifact, 'location'>): number {
    const normalized = normalizeArtifactUri(uri, this.opts.workspaceRoot);
    return this.registerNormalizedArtifact(normalized, metadata);
  }

  private registerNormalizedArtifact(normalized: string, metadata?: Omit<SarifArtifact, 'location'>): number {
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
        location: { uri: normalized, uriBaseId: '%SRCROOT%', index },
        ...metadata,
      },
    });
    return index;
  }

  addInvocation(invocation: SarifInvocation): this {
    this.invocations.push(invocation);
    return this;
  }

  addFinding(input: AddFindingInput): this {
    let ruleEntry = this.rulesMap.get(input.ruleId);
    if (!ruleEntry) {
      this.addRule({ id: input.ruleId });
      ruleEntry = this.rulesMap.get(input.ruleId)!;
    }

    const result: SarifResult = {
      ruleId: input.ruleId,
      ruleIndex: ruleEntry.index,
      level: input.level ?? ruleEntry.descriptor.defaultConfiguration?.level ?? 'warning',
      message: {
        text: input.message,
        ...(input.markdownMessage ? { markdown: input.markdownMessage } : {}),
      },
    };

    if (input.kind) {
      result.kind = input.kind;
    }

    if (input.file) {
      const normalizedUri = normalizeArtifactUri(input.file, this.opts.workspaceRoot);
      const artifactIndex = this.registerNormalizedArtifact(normalizedUri);
      const startLine =
        input.startLine !== undefined && Number.isFinite(input.startLine)
          ? Math.max(1, Math.trunc(input.startLine))
          : undefined;
      const startColumn =
        input.startColumn !== undefined && Number.isFinite(input.startColumn)
          ? Math.max(1, Math.trunc(input.startColumn))
          : undefined;
      const endLine =
        input.endLine !== undefined && Number.isFinite(input.endLine) && startLine !== undefined
          ? Math.max(startLine, Math.trunc(input.endLine))
          : undefined;
      const sameLine = endLine === undefined || (startLine !== undefined && endLine === startLine);
      const endColumn =
        input.endColumn !== undefined && Number.isFinite(input.endColumn)
          ? Math.max(sameLine && startColumn !== undefined ? startColumn : 1, Math.trunc(input.endColumn))
          : undefined;

      result.locations = [
        {
          physicalLocation: {
            artifactLocation: {
              uri: normalizedUri,
              uriBaseId: '%SRCROOT%',
              index: artifactIndex,
            },
            ...(startLine !== undefined
              ? {
                  region: {
                    startLine,
                    ...(startColumn !== undefined ? { startColumn } : {}),
                    ...(endLine !== undefined ? { endLine } : {}),
                    ...(endColumn !== undefined ? { endColumn } : {}),
                    ...(input.snippet !== undefined ? { snippet: { text: input.snippet } } : {}),
                  },
                }
              : {}),
          },
        },
      ];
    }

    const lineSource = input.lineContentForFingerprint ?? input.snippet;
    const partialFingerprints: Record<string, string> = {
      ...(input.partialFingerprints ?? {}),
    };
    if (!partialFingerprints['primaryLocationLineHash'] && lineSource !== undefined) {
      partialFingerprints['primaryLocationLineHash'] = computeLineFingerprint({
        lineContent: lineSource,
        ruleId: input.ruleId,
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

  buildRun(): SarifRun {
    const rules = Array.from(this.rulesMap.values())
      .sort((a, b) => a.index - b.index)
      .map((r) => r.descriptor);
    const artifacts = Array.from(this.artifactsMap.values())
      .sort((a, b) => a.index - b.index)
      .map((a) => a.artifact);

    const run: SarifRun = {
      tool: {
        driver: {
          name: this.opts.toolName,
          ...(this.opts.toolVersion
            ? {
                version: this.opts.toolVersion,
                ...(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(this.opts.toolVersion)
                  ? { semanticVersion: this.opts.toolVersion }
                  : {}),
              }
            : {}),
          ...(this.opts.informationUri ? { informationUri: this.opts.informationUri } : {}),
          ...(this.opts.organization ? { organization: this.opts.organization } : {}),
          ...(rules.length > 0 ? { rules } : {}),
        },
      },
      results: this.results.map((r) => structuredClone(r)),
      columnKind: 'utf16CodeUnits',
    };

    if (artifacts.length > 0) {
      run.artifacts = artifacts;
      run.originalUriBaseIds = {
        '%SRCROOT%': {
          description: { text: 'Repository root directory' },
        },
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

  build(): SarifLog {
    return {
      $schema: SARIF_SCHEMA_URL,
      version: '2.1.0',
      runs: [this.buildRun()],
    };
  }
}

/**
 * Validates an unknown object against OASIS SARIF 2.1.0 structural and semantic invariants.
 */
export function validateSarifLog(input: unknown): SarifValidationResult {
  const errors: ValidationIssue[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: [{ instancePath: '', message: 'SARIF log must be a JSON object' }] };
  }

  if (input['version'] !== '2.1.0') {
    errors.push({
      instancePath: '/version',
      message: `Expected SARIF version "2.1.0", received ${JSON.stringify(input['version'])}`,
    });
  }

  if (input['$schema'] !== undefined && typeof input['$schema'] !== 'string') {
    errors.push({ instancePath: '/$schema', message: '$schema must be a string URI when present' });
  }

  const runs = input['runs'];
  if (!Array.isArray(runs)) {
    errors.push({ instancePath: '/runs', message: 'runs must be an array' });
    return { valid: false, errors };
  }

  runs.forEach((run, runIdx) => {
    const runPath = `/runs/${runIdx}`;
    if (!isPlainObject(run)) {
      errors.push({ instancePath: runPath, message: 'Run entry must be an object' });
      return;
    }

    if (
      run['columnKind'] !== undefined &&
      (typeof run['columnKind'] !== 'string' || !VALID_COLUMN_KINDS.has(run['columnKind']))
    ) {
      errors.push({
        instancePath: `${runPath}/columnKind`,
        message: `Invalid columnKind ${JSON.stringify(run['columnKind'])}; expected "utf16CodeUnits" or "unicodeCodePoints"`,
      });
    }

    const tool = run['tool'];
    let rulesCount = 0;
    const ruleIds = new Map<string, number>();

    if (!isPlainObject(tool) || !isPlainObject(tool['driver'])) {
      errors.push({ instancePath: `${runPath}/tool/driver`, message: 'tool.driver object is required' });
    } else {
      const driver = tool['driver'];
      if (typeof driver['name'] !== 'string' || driver['name'].trim().length === 0) {
        errors.push({
          instancePath: `${runPath}/tool/driver/name`,
          message: 'tool.driver.name must be a non-empty string',
        });
      }
      if (driver['rules'] !== undefined) {
        if (!Array.isArray(driver['rules'])) {
          errors.push({
            instancePath: `${runPath}/tool/driver/rules`,
            message: 'tool.driver.rules must be an array',
          });
        } else {
          rulesCount = driver['rules'].length;
          driver['rules'].forEach((rule, rIdx) => {
            const rulePath = `${runPath}/tool/driver/rules/${rIdx}`;
            if (!isPlainObject(rule) || typeof rule['id'] !== 'string' || rule['id'].trim().length === 0) {
              errors.push({ instancePath: `${rulePath}/id`, message: 'Rule descriptor requires a non-empty string id' });
              return;
            }
            if (ruleIds.has(rule['id'])) {
              errors.push({
                instancePath: `${rulePath}/id`,
                message: `Duplicate rule id "${rule['id']}" in tool.driver.rules`,
              });
            } else {
              ruleIds.set(rule['id'], rIdx);
            }
            const defaultCfg = rule['defaultConfiguration'];
            if (defaultCfg !== undefined) {
              if (!isPlainObject(defaultCfg)) {
                errors.push({
                  instancePath: `${rulePath}/defaultConfiguration`,
                  message: 'defaultConfiguration must be an object when present',
                });
              } else if (
                defaultCfg['level'] !== undefined &&
                (typeof defaultCfg['level'] !== 'string' || !VALID_LEVELS.has(defaultCfg['level']))
              ) {
                errors.push({
                  instancePath: `${rulePath}/defaultConfiguration/level`,
                  message: `Invalid rule defaultConfiguration.level ${JSON.stringify(defaultCfg['level'])}`,
                });
              }
            }
          });
        }
      }
    }

    const artifacts = run['artifacts'];
    let artifactsList: unknown[] | undefined;
    if (artifacts !== undefined) {
      if (!Array.isArray(artifacts)) {
        errors.push({ instancePath: `${runPath}/artifacts`, message: 'artifacts must be an array when present' });
      } else {
        artifactsList = artifacts;
        artifacts.forEach((artItem, aIdx) => {
          const artPath = `${runPath}/artifacts/${aIdx}`;
          if (!isPlainObject(artItem)) {
            errors.push({ instancePath: artPath, message: 'artifact must be an object' });
            return;
          }
          const loc = artItem['location'];
          if (loc !== undefined) {
            if (!isPlainObject(loc)) {
              errors.push({ instancePath: `${artPath}/location`, message: 'artifact.location must be an object' });
            } else if (loc['uri'] !== undefined && (typeof loc['uri'] !== 'string' || loc['uri'].trim().length === 0)) {
              errors.push({
                instancePath: `${artPath}/location/uri`,
                message: 'artifact.location.uri must be a non-empty string when present',
              });
            }
          }
        });
      }
    }

    const results = run['results'];
    if (!Array.isArray(results)) {
      errors.push({ instancePath: `${runPath}/results`, message: 'results must be an array' });
      return;
    }

    results.forEach((res, resIdx) => {
      const resPath = `${runPath}/results/${resIdx}`;
      if (!isPlainObject(res)) {
        errors.push({ instancePath: resPath, message: 'Result must be an object' });
        return;
      }

      if (res['ruleId'] !== undefined) {
        if (typeof res['ruleId'] !== 'string' || res['ruleId'].trim().length === 0) {
          errors.push({ instancePath: `${resPath}/ruleId`, message: 'ruleId must be a non-empty string when present' });
        }
      } else if (res['ruleIndex'] === undefined) {
        errors.push({
          instancePath: `${resPath}/ruleId`,
          message: 'Result must specify at least ruleId or ruleIndex',
        });
      }

      if (res['ruleIndex'] !== undefined) {
        const ri = res['ruleIndex'];
        if (typeof ri !== 'number' || !Number.isInteger(ri) || ri < 0 || ri >= rulesCount) {
          errors.push({
            instancePath: `${resPath}/ruleIndex`,
            message: `ruleIndex ${String(ri)} is out of bounds for rules array of length ${rulesCount}`,
          });
        } else if (typeof res['ruleId'] === 'string' && ruleIds.has(res['ruleId'])) {
          const expectedIdx = ruleIds.get(res['ruleId']);
          if (expectedIdx !== ri) {
            errors.push({
              instancePath: `${resPath}/ruleIndex`,
              message: `ruleIndex ${ri} does not match rule "${res['ruleId']}" at index ${expectedIdx}`,
            });
          }
        }
      }

      if (res['level'] !== undefined && (typeof res['level'] !== 'string' || !VALID_LEVELS.has(res['level']))) {
        errors.push({
          instancePath: `${resPath}/level`,
          message: `Invalid SARIF level ${JSON.stringify(res['level'])}`,
        });
      }

      if (res['kind'] !== undefined && (typeof res['kind'] !== 'string' || !VALID_KINDS.has(res['kind']))) {
        errors.push({
          instancePath: `${resPath}/kind`,
          message: `Invalid SARIF kind ${JSON.stringify(res['kind'])}`,
        });
      }

      if (
        !isPlainObject(res['message']) ||
        (typeof res['message']['text'] !== 'string' && typeof res['message']['id'] !== 'string')
      ) {
        errors.push({
          instancePath: `${resPath}/message/text`,
          message: 'message must specify a string message.text or message.id',
        });
      }

      if (res['locations'] !== undefined) {
        if (!Array.isArray(res['locations'])) {
          errors.push({ instancePath: `${resPath}/locations`, message: 'locations must be an array' });
        } else {
          res['locations'].forEach((loc, locIdx) => {
            const locPath = `${resPath}/locations/${locIdx}`;
            if (!isPlainObject(loc)) {
              errors.push({ instancePath: locPath, message: 'Location must be an object' });
              return;
            }
            const phys = loc['physicalLocation'];
            if (phys !== undefined) {
              if (!isPlainObject(phys)) {
                errors.push({
                  instancePath: `${locPath}/physicalLocation`,
                  message: 'physicalLocation must be an object',
                });
                return;
              }
              const art = phys['artifactLocation'];
              if (art === undefined && isPlainObject(phys['address'])) {
                // OASIS SARIF 2.1.0 §3.29.3 allows address-only physicalLocation without artifactLocation
              } else if (!isPlainObject(art)) {
                errors.push({
                  instancePath: `${locPath}/physicalLocation/artifactLocation`,
                  message: 'artifactLocation must be an object',
                });
              } else {
                const hasUri = art['uri'] !== undefined;
                const hasValidUri = typeof art['uri'] === 'string' && art['uri'].trim().length > 0;
                const hasIndex = art['index'] !== undefined;
                if (hasUri && !hasValidUri) {
                  errors.push({
                    instancePath: `${locPath}/physicalLocation/artifactLocation/uri`,
                    message: 'artifactLocation.uri must be a non-empty string',
                  });
                } else if (!hasUri && !hasIndex) {
                  errors.push({
                    instancePath: `${locPath}/physicalLocation/artifactLocation`,
                    message: 'artifactLocation must specify either a non-empty uri or an integer index',
                  });
                }
                if (hasIndex) {
                  const ai = art['index'];
                  if (
                    typeof ai !== 'number' ||
                    !Number.isInteger(ai) ||
                    ai < 0 ||
                    artifactsList === undefined ||
                    ai >= artifactsList.length
                  ) {
                    errors.push({
                      instancePath: `${locPath}/physicalLocation/artifactLocation/index`,
                      message: `artifactLocation.index ${String(ai)} is out of bounds`,
                    });
                  } else if (hasValidUri) {
                    const targetArt = artifactsList[ai];
                    if (
                      isPlainObject(targetArt) &&
                      isPlainObject(targetArt['location']) &&
                      typeof targetArt['location']['uri'] === 'string' &&
                      targetArt['location']['uri'] !== art['uri']
                    ) {
                      errors.push({
                        instancePath: `${locPath}/physicalLocation/artifactLocation/index`,
                        message: `artifactLocation.index ${ai} points to "${targetArt['location']['uri']}" instead of "${art['uri']}"`,
                      });
                    }
                  }
                }
              }

              const reg = phys['region'];
              if (reg !== undefined) {
                validateRegion(reg, `${locPath}/physicalLocation/region`, errors);
              }
              const ctxReg = phys['contextRegion'];
              if (ctxReg !== undefined) {
                validateRegion(ctxReg, `${locPath}/physicalLocation/contextRegion`, errors);
              }
            }
          });
        }
      }
    });
  });

  return { valid: errors.length === 0, errors };
}

function validateRegion(reg: unknown, regPath: string, errors: ValidationIssue[]): void {
  if (!isPlainObject(reg)) {
    errors.push({ instancePath: regPath, message: 'region must be an object' });
    return;
  }
  const charOffset = reg['charOffset'];
  const byteOffset = reg['byteOffset'];
  const charLength = reg['charLength'];
  const byteLength = reg['byteLength'];

  if (charOffset !== undefined && (typeof charOffset !== 'number' || !Number.isInteger(charOffset) || charOffset < 0)) {
    errors.push({ instancePath: `${regPath}/charOffset`, message: 'charOffset must be an integer >= 0' });
  }
  if (charLength !== undefined && (typeof charLength !== 'number' || !Number.isInteger(charLength) || charLength < 0)) {
    errors.push({ instancePath: `${regPath}/charLength`, message: 'charLength must be an integer >= 0' });
  }
  if (byteOffset !== undefined && (typeof byteOffset !== 'number' || !Number.isInteger(byteOffset) || byteOffset < 0)) {
    errors.push({ instancePath: `${regPath}/byteOffset`, message: 'byteOffset must be an integer >= 0' });
  }
  if (byteLength !== undefined && (typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength < 0)) {
    errors.push({ instancePath: `${regPath}/byteLength`, message: 'byteLength must be an integer >= 0' });
  }

  const startLine = reg['startLine'];
  const hasOffsetAnchor = charOffset !== undefined || byteOffset !== undefined;
  if (startLine === undefined) {
    if (!hasOffsetAnchor) {
      errors.push({
        instancePath: `${regPath}/startLine`,
        message: 'startLine must be an integer >= 1 (unless charOffset or byteOffset is provided)',
      });
      return;
    }
    if (reg['startColumn'] !== undefined || reg['endLine'] !== undefined || reg['endColumn'] !== undefined) {
      errors.push({
        instancePath: `${regPath}/startLine`,
        message: 'startLine is required when startColumn, endLine, or endColumn is present',
      });
    }
    return;
  }

  if (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1) {
    errors.push({ instancePath: `${regPath}/startLine`, message: 'startLine must be an integer >= 1' });
    return;
  }
  const startColumn = reg['startColumn'];
  if (startColumn !== undefined && (typeof startColumn !== 'number' || !Number.isInteger(startColumn) || startColumn < 1)) {
    errors.push({ instancePath: `${regPath}/startColumn`, message: 'startColumn must be an integer >= 1' });
  }
  const endLine = reg['endLine'];
  if (endLine !== undefined) {
    if (typeof endLine !== 'number' || !Number.isInteger(endLine) || endLine < startLine) {
      errors.push({
        instancePath: `${regPath}/endLine`,
        message: `endLine (${String(endLine)}) must be an integer >= startLine (${startLine})`,
      });
    }
  }
  const endColumn = reg['endColumn'];
  if (endColumn !== undefined) {
    if (typeof endColumn !== 'number' || !Number.isInteger(endColumn) || endColumn < 1) {
      errors.push({ instancePath: `${regPath}/endColumn`, message: 'endColumn must be an integer >= 1' });
    } else if (
      (endLine === undefined || endLine === startLine) &&
      typeof startColumn === 'number' &&
      endColumn < startColumn
    ) {
      errors.push({
        instancePath: `${regPath}/endColumn`,
        message: `endColumn (${endColumn}) must be >= startColumn (${startColumn}) on the same line`,
      });
    }
  }
}

export interface MergeSarifOptions {
  combineRunsByTool?: boolean;
  deduplicateResults?: boolean;
}

/**
 * Merges multiple SARIF 2.1.0 logs into a single valid log, combining runs from the same
 * tool driver and deduplicating identical results produced across matrix CI jobs.
 */
export function mergeSarifLogs(logs: readonly SarifLog[], options?: MergeSarifOptions): SarifLog {
  const combineByTool = options?.combineRunsByTool ?? true;
  const deduplicate = options?.deduplicateResults ?? true;

  if (!combineByTool) {
    return {
      $schema: SARIF_SCHEMA_URL,
      version: '2.1.0',
      runs: logs.flatMap((l) => l.runs.map((r) => structuredClone(r))),
    };
  }

  const mergedRuns = new Map<
    string,
    {
      driver: SarifRun['tool']['driver'];
      extensionsMap: Map<string, NonNullable<SarifRun['tool']['extensions']>[number]>;
      rulesMap: Map<string, { index: number; descriptor: SarifReportingDescriptor }>;
      artifactsMap: Map<string, { index: number; artifact: SarifArtifact }>;
      seenResults: Set<string>;
      results: SarifResult[];
      invocations: SarifInvocation[];
      originalUriBaseIds: Map<string, SarifArtifactLocation>;
      automationDetails?: SarifRun['automationDetails'];
      columnKind?: SarifRun['columnKind'];
    }
  >();

  for (const log of logs) {
    for (const run of log.runs) {
      const effectiveColumnKind = run.columnKind ?? 'utf16CodeUnits';
      const driverKey = `${run.tool.driver.name}::${run.tool.driver.version ?? ''}::${effectiveColumnKind}`;
      let state = mergedRuns.get(driverKey);
      if (!state) {
        const { rules: _ignoredRules, ...driverMeta } = run.tool.driver;
        state = {
          driver: structuredClone(driverMeta),
          extensionsMap: new Map(),
          rulesMap: new Map(),
          artifactsMap: new Map(),
          seenResults: new Set(),
          results: [],
          invocations: [],
          originalUriBaseIds: new Map(),
          ...(run.columnKind ? { columnKind: run.columnKind } : {}),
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
        const extKey = `${ext.name}::${ext.version ?? ''}`;
        if (!state.extensionsMap.has(extKey)) {
          state.extensionsMap.set(extKey, structuredClone(ext));
        }
      }
      if (run.originalUriBaseIds) {
        for (const [k, v] of Object.entries(run.originalUriBaseIds)) {
          if (!state.originalUriBaseIds.has(k)) {
            state.originalUriBaseIds.set(k, structuredClone(v));
          }
        }
      }

      for (const rule of run.tool.driver.rules ?? []) {
        if (!state.rulesMap.has(rule.id)) {
          state.rulesMap.set(rule.id, {
            index: state.rulesMap.size,
            descriptor: structuredClone(rule),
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
        // Resolve effective level against the ORIGINAL run BEFORE re-indexing res.ruleIndex
        const effectiveLevel = resolveEffectiveResultLevel(rawResult, run);
        const res = structuredClone(rawResult);
        const resolvedRuleId =
          res.ruleId ??
          (res.ruleIndex !== undefined ? run.tool.driver.rules?.[res.ruleIndex]?.id : undefined) ??
          'unknown-rule';
        res.ruleId = resolvedRuleId;
        let ruleEntry = state.rulesMap.get(resolvedRuleId);
        if (!ruleEntry) {
          const fallbackDesc =
            res.ruleIndex !== undefined && run.tool.driver.rules?.[res.ruleIndex]
              ? structuredClone(run.tool.driver.rules[res.ruleIndex]!)
              : { id: resolvedRuleId };
          ruleEntry = { index: state.rulesMap.size, descriptor: fallbackDesc };
          state.rulesMap.set(resolvedRuleId, ruleEntry);
        }
        res.ruleIndex = ruleEntry.index;

        for (const loc of res.locations ?? []) {
          const artLoc = loc.physicalLocation?.artifactLocation;
          if (artLoc && !artLoc.uri && artLoc.index !== undefined) {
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
                    ...(artLoc.uriBaseId ? { uriBaseId: artLoc.uriBaseId } : {}),
                    index: idx,
                  },
                },
              };
              state.artifactsMap.set(artLoc.uri, artEntry);
            }
            artLoc.index = artEntry.index;
          }
        }

        const dedupKey = computeResultDedupKey(res, effectiveLevel);
        if (deduplicate && state.seenResults.has(dedupKey)) {
          continue;
        }
        state.seenResults.add(dedupKey);
        state.results.push(res);
      }
    }
  }

  const runs: SarifRun[] = [];
  for (const state of mergedRuns.values()) {
    const rules = Array.from(state.rulesMap.values())
      .sort((a, b) => a.index - b.index)
      .map((r) => r.descriptor);
    const artifacts = Array.from(state.artifactsMap.values())
      .sort((a, b) => a.index - b.index)
      .map((a) => a.artifact);

    const extensions = Array.from(state.extensionsMap.values());
    const run: SarifRun = {
      tool: {
        driver: {
          ...state.driver,
          ...(rules.length > 0 ? { rules } : {}),
        },
        ...(extensions.length > 0 ? { extensions } : {}),
      },
      results: state.results,
      columnKind: state.columnKind ?? 'utf16CodeUnits',
    };
    if (artifacts.length > 0) run.artifacts = artifacts;
    if (state.originalUriBaseIds.size > 0) {
      const baseIdsObj: Record<string, SarifArtifactLocation> = {};
      for (const [k, v] of state.originalUriBaseIds.entries()) {
        Object.defineProperty(baseIdsObj, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      run.originalUriBaseIds = baseIdsObj;
    }
    if (state.invocations.length > 0) run.invocations = state.invocations;
    if (state.automationDetails) run.automationDetails = state.automationDetails;
    runs.push(run);
  }

  return {
    $schema: SARIF_SCHEMA_URL,
    version: '2.1.0',
    runs,
  };
}

/**
 * Resolves a SARIF result's effective level per OASIS SARIF 2.1.0 §3.27.10,
 * inheriting `defaultConfiguration.level` from its rule descriptor when `result.level` is omitted.
 */
export function resolveEffectiveResultLevel(
  res: SarifResult,
  run: SarifRun,
  rulesById?: ReadonlyMap<string, SarifReportingDescriptor>,
): SarifLevel {
  if (res.level !== undefined) return res.level;
  const indexedRule = res.ruleIndex !== undefined ? run.tool.driver.rules?.[res.ruleIndex] : undefined;
  const rule =
    indexedRule ??
    (res.ruleId
      ? rulesById
        ? rulesById.get(res.ruleId)
        : run.tool.driver.rules?.find((r) => r.id === res.ruleId)
      : undefined);
  return rule?.defaultConfiguration?.level ?? 'warning';
}

function getResultMessageText(res: SarifResult): string {
  const msg = res.message as { text?: string; id?: string } | undefined;
  return msg?.text ?? msg?.id ?? '';
}

function computeResultDedupKey(res: SarifResult, effectiveLevel?: SarifLevel): string {
  const firstLoc = res.locations?.[0];
  const phys = firstLoc?.physicalLocation as
    | (NonNullable<typeof firstLoc>['physicalLocation'] & {
        address?: { absoluteAddress?: number; relativeAddress?: number; fullyQualifiedName?: string };
      })
    | undefined;
  const uri = phys?.artifactLocation?.uri ?? '';
  const line = phys?.region?.startLine ?? 0;
  const col = phys?.region?.startColumn ?? 0;
  const byteOff = phys?.region?.byteOffset ?? -1;
  const charOff = phys?.region?.charOffset ?? -1;
  const addrKey = phys?.address
    ? `${phys.address.absoluteAddress ?? ''}:${phys.address.relativeAddress ?? ''}:${phys.address.fullyQualifiedName ?? ''}`
    : '';
  const logicalKey = firstLoc?.logicalLocations
    ? firstLoc.logicalLocations.map((l) => `${l.fullyQualifiedName ?? l.name ?? ''}:${l.kind ?? ''}`).join(',')
    : '';
  const hash = res.partialFingerprints?.['primaryLocationLineHash'] ?? '';
  const suppressedFlag = isActivelySuppressed(res) ? 'suppressed' : 'active';
  const kind = res.kind ?? 'fail';
  return JSON.stringify([
    res.ruleId ?? res.ruleIndex ?? '',
    effectiveLevel ?? res.level ?? 'warning',
    kind,
    suppressedFlag,
    uri,
    line,
    col,
    byteOff,
    charOff,
    addrKey,
    logicalKey,
    hash,
    getResultMessageText(res),
  ]);
}

/**
 * Formats SARIF results as properly escaped GitHub Actions workflow commands
 * (`::error ...::`, `::warning ...::`, `::notice ...::`).
 */
export function sarifToGitHubAnnotations(log: SarifLog): string[] {
  const lines: string[] = [];
  for (const run of log.runs) {
    const toolName = run.tool.driver.name;
    const rulesById = new Map((run.tool.driver.rules ?? []).map((r) => [r.id, r]));
    for (const res of run.results) {
      if (isActivelySuppressed(res)) continue;
      const effectiveLevel = resolveEffectiveResultLevel(res, run, rulesById);
      if (effectiveLevel === 'none' || res.kind === 'pass' || res.kind === 'notApplicable') continue;

      const severity =
        effectiveLevel === 'error' ? 'error' : effectiveLevel === 'note' ? 'notice' : 'warning';
      const loc = res.locations?.[0]?.physicalLocation;
      const params: string[] = [];

      if (loc?.artifactLocation?.uri) {
        let decodedUri = loc.artifactLocation.uri;
        try {
          decodedUri = decodeURIComponent(decodedUri);
        } catch {
          // keep raw URI if malformed percent-encoding
        }
        params.push(`file=${escapeActionProperty(decodedUri)}`);
      }
      if (loc?.region?.startLine !== undefined) {
        params.push(`line=${loc.region.startLine}`);
      }
      if (loc?.region?.endLine !== undefined) {
        params.push(`endLine=${loc.region.endLine}`);
      }
      if (loc?.region?.startColumn !== undefined) {
        params.push(`col=${loc.region.startColumn}`);
      }
      if (loc?.region?.endColumn !== undefined) {
        params.push(`endColumn=${loc.region.endColumn}`);
      }
      const effectiveRuleId =
        res.ruleId ?? (res.ruleIndex !== undefined ? run.tool.driver.rules?.[res.ruleIndex]?.id : undefined) ?? 'rule';
      params.push(`title=${escapeActionProperty(`${toolName} (${effectiveRuleId})`)}`);

      const paramBlock = params.length > 0 ? ` ${params.join(',')}` : '';
      lines.push(`::${severity}${paramBlock}::${escapeActionData(getResultMessageText(res))}`);
    }
  }
  return lines;
}

function escapeActionData(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeActionProperty(value: string): string {
  return escapeActionData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export type SarifLevel = 'error' | 'warning' | 'note' | 'none';
export type SarifKind = 'notApplicable' | 'pass' | 'fail' | 'review' | 'open' | 'informational';

export interface SarifMessage {
  text: string;
  markdown?: string;
  id?: string;
  arguments?: string[];
}

export interface SarifMultiformatMessage {
  text: string;
  markdown?: string;
}

export interface SarifReportingConfiguration {
  level?: SarifLevel;
  enabled?: boolean;
  rank?: number;
}

export interface SarifReportingDescriptor {
  id: string;
  name?: string;
  shortDescription?: SarifMultiformatMessage;
  fullDescription?: SarifMultiformatMessage;
  helpUri?: string;
  help?: SarifMultiformatMessage;
  defaultConfiguration?: SarifReportingConfiguration;
  properties?: Record<string, unknown>;
}

export interface SarifToolComponent {
  name: string;
  version?: string;
  semanticVersion?: string;
  informationUri?: string;
  organization?: string;
  rules?: SarifReportingDescriptor[];
}

export interface SarifTool {
  driver: SarifToolComponent;
  extensions?: SarifToolComponent[];
}

export interface SarifArtifactLocation {
  uri?: string;
  uriBaseId?: string;
  index?: number;
  description?: SarifMessage;
}

export interface SarifArtifactContent {
  text?: string;
  rendered?: SarifMultiformatMessage;
}

export interface SarifRegion {
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
  charOffset?: number;
  charLength?: number;
  byteOffset?: number;
  byteLength?: number;
  snippet?: SarifArtifactContent;
}

export interface SarifPhysicalLocation {
  artifactLocation: SarifArtifactLocation;
  region?: SarifRegion;
  contextRegion?: SarifRegion;
}

export interface SarifLogicalLocation {
  name?: string;
  fullyQualifiedName?: string;
  kind?: string;
}

export interface SarifLocation {
  physicalLocation?: SarifPhysicalLocation;
  logicalLocations?: SarifLogicalLocation[];
  message?: SarifMessage;
}

export interface SarifReplacement {
  deletedRegion: SarifRegion;
  insertedContent?: SarifArtifactContent;
}

export interface SarifArtifactChange {
  artifactLocation: SarifArtifactLocation;
  replacements: SarifReplacement[];
}

export interface SarifFix {
  description?: SarifMessage;
  artifactChanges: SarifArtifactChange[];
}

export interface SarifSuppression {
  kind: 'inSource' | 'external';
  status?: 'accepted' | 'underReview' | 'rejected';
  justification?: string;
}

export interface SarifArtifact {
  location: SarifArtifactLocation;
  mimeType?: string;
  length?: number;
  hashes?: Record<string, string>;
}

export interface SarifInvocation {
  executionSuccessful: boolean;
  commandLine?: string;
  arguments?: string[];
  workingDirectory?: SarifArtifactLocation;
  exitCode?: number;
  startTimeUtc?: string;
  endTimeUtc?: string;
}

export interface SarifResult {
  ruleId?: string;
  ruleIndex?: number;
  level?: SarifLevel;
  kind?: SarifKind;
  message: SarifMessage;
  locations?: SarifLocation[];
  partialFingerprints?: Record<string, string>;
  fingerprints?: Record<string, string>;
  fixes?: SarifFix[];
  suppressions?: SarifSuppression[];
  properties?: Record<string, unknown>;
}

export interface SarifRun {
  tool: SarifTool;
  results: SarifResult[];
  artifacts?: SarifArtifact[];
  invocations?: SarifInvocation[];
  originalUriBaseIds?: Record<string, SarifArtifactLocation>;
  automationDetails?: {
    id?: string;
    guid?: string;
  };
  columnKind?: 'utf16CodeUnits' | 'unicodeCodePoints';
}

export interface SarifLog {
  $schema?: string;
  version: '2.1.0';
  runs: SarifRun[];
}

export interface ValidationIssue {
  instancePath: string;
  message: string;
}

export interface SarifValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
}

export interface JUnitProperty {
  name: string;
  value: string;
}

export interface JUnitFailure {
  message: string;
  type?: string;
  details?: string;
}

export interface JUnitTestCase {
  name: string;
  classname?: string;
  time?: number;
  file?: string;
  line?: number;
  assertions?: number;
  skipped?: { message?: string } | boolean;
  failures?: JUnitFailure[];
  errors?: JUnitFailure[];
  systemOut?: string;
  systemErr?: string;
}

export interface JUnitTestSuite {
  name: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  time?: number;
  timestamp?: string;
  hostname?: string;
  file?: string;
  properties?: JUnitProperty[];
  testcases: JUnitTestCase[];
  systemOut?: string;
  systemErr?: string;
}

export interface JUnitTestSuites {
  name?: string;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  time?: number;
  suites: JUnitTestSuite[];
}

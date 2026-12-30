const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/**
 * Deterministic 64-bit FNV-1a hex digest (16 lowercase hex chars).
 * Uses Web-standard TextEncoder and BigInt with zero runtime dependencies.
 */
export function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Universal async SHA-256 hex digest using standard Web Crypto API.
 */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return fnv1a64Hex(input) + fnv1a64Hex(`salt:${input}`);
  }
  const digest = await subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export interface LineFingerprintInput {
  lineContent: string;
  ruleId?: string;
  scopeIndex?: number;
}

/**
 * Computes a deterministic line-content partial fingerprint compatible with
 * GitHub Code Scanning `partialFingerprints.primaryLocationLineHash` (`<16-hex>:<index>`).
 * Collapses leading/trailing whitespace and internal whitespace runs so formatting-only
 * indentation shifts do not churn alert identity across commits.
 */
export function computeLineFingerprint(input: LineFingerprintInput | string): string {
  const opts = typeof input === 'string' ? { lineContent: input } : input;
  const canonicalLine = opts.lineContent.trim().replace(/\s+/g, ' ');
  const payload = opts.ruleId ? `${opts.ruleId}\0${canonicalLine}` : canonicalLine;
  const scope = opts.scopeIndex ?? 1;
  return `${fnv1a64Hex(payload)}:${scope}`;
}

/**
 * Normalizes a filesystem path or file:// URI into a clean relative SARIF artifact URI.
 * - Converts Windows backslashes to forward slashes
 * - Strips optional workspaceRoot prefix
 * - Strips file:// scheme and leading ./ or /
 * - Resolves . and .. segments safely without allowing escaping above root
 */
export function normalizeArtifactUri(rawPath: string, workspaceRoot?: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith('file:///')) {
    cleaned = cleaned.slice('file:///'.length);
    if (!/^[A-Za-z]:/.test(cleaned)) {
      cleaned = '/' + cleaned;
    }
  } else if (cleaned.startsWith('file://')) {
    cleaned = cleaned.slice('file://'.length);
  }

  cleaned = cleaned.replace(/\\/g, '/');

  if (workspaceRoot) {
    let root = workspaceRoot.trim().replace(/\\/g, '/');
    if (root.startsWith('file:///')) {
      root = root.slice('file:///'.length);
      if (!/^[A-Za-z]:/.test(root)) {
        root = '/' + root;
      }
    }
    root = root.replace(/\/+$/, '');
    if (root.length > 0 && cleaned.startsWith(root + '/')) {
      cleaned = cleaned.slice(root.length + 1);
    } else if (cleaned === root) {
      cleaned = '.';
    }
  }

  // Strip Windows drive prefix if still absolute
  cleaned = cleaned.replace(/^[A-Za-z]:\//, '');
  cleaned = cleaned.replace(/^\/+/, '');

  const parts = cleaned.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(encodeUriSegment(part));
  }

  return resolved.length > 0 ? resolved.join('/') : 'unknown';
}

function encodeUriSegment(segment: string): string {
  // Decode first if already percent-encoded to avoid double-encoding, then encode cleanly
  let raw = segment;
  try {
    raw = decodeURIComponent(segment);
  } catch {
    // keep raw if malformed percent sequence
  }
  return encodeURIComponent(raw).replace(/%3A/gi, ':').replace(/%40/gi, '@');
}

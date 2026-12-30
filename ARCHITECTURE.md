# Architecture — `ci-report-kit`

## Design Invariants

1. **Web-Standards Core (`src/index.ts`) vs. Node I/O Subpath (`src/node.ts`):**
   Core builders, validators, XML 1.0 parsers, and FNV-1a/Web-Crypto fingerprinters avoid `node:fs` and `node:path` imports so `ci-report-kit` runs unmodified inside Cloudflare Workers, Deno, Bun, and browser sandboxes.
2. **XXE-Immune XML 1.0 Parser (`src/xml.ts`):**
   `parseXmlDocument` uses a bounded iterative tag stack (`MAX_XML_DEPTH = 128`), skips `<!DOCTYPE ...>` declarations without entity expansion, strips forbidden W3C XML 1.0 Fifth Edition control characters and unpaired UTF-16 surrogates, and safely splits `]]>` inside CDATA sections.
3. **Alert-Stable Fingerprinting (`src/fingerprint.ts`):**
   `computeLineFingerprint` canonicalizes whitespace runs before hashing with 64-bit FNV-1a (`<16-hex>:1`), matching GitHub Code Scanning's `partialFingerprints.primaryLocationLineHash` contract across indentation and line-number shifts.

export interface XmlNode {
  tag: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/**
 * Strips characters forbidden by the W3C XML 1.0 (Fifth Edition) specification:
 * Valid XML 1.0 chars: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]
 * Also strips unpaired UTF-16 surrogates.
 */
export function stripInvalidXml10Chars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += input[i]!;
    }
  }
  return out;
}

export function escapeXmlText(input: string): string {
  const clean = stripInvalidXml10Chars(input);
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXmlAttr(input: string): string {
  return escapeXmlText(input)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;')
    .replace(/\t/g, '&#9;');
}

export function wrapCdata(input: string): string {
  const clean = stripInvalidXml10Chars(input);
  const safe = clean.replace(/]]>/g, ']]]]><![CDATA[>');
  return `<![CDATA[${safe}]]>`;
}

export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        let codePoint = NaN;
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          codePoint = Number.parseInt(entity.slice(2), 16);
        } else if (entity.startsWith('#')) {
          codePoint = Number.parseInt(entity.slice(1), 10);
        }
        if (
          Number.isFinite(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return stripInvalidXml10Chars(String.fromCodePoint(codePoint));
        }
        return full;
      }
    }
  });
}

const MAX_XML_DEPTH = 128;

/**
 * Safe, zero-dependency iterative XML 1.0 document parser for JUnit reports.
 * Never resolves external DTDs or custom entities (immune to XXE and entity-expansion bombs).
 */
export function parseXmlDocument(xml: string): XmlNode {
  // XML 1.0 §2.11 end-of-line normalization
  const src = xml.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!src) {
    throw new Error('XML input is empty');
  }

  let pos = 0;
  const len = src.length;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      const trailing = src.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1]!.text += stripInvalidXml10Chars(decodeXmlEntities(trailing));
      } else if (trailing.trim().length > 0) {
        throw new Error('Unexpected text outside XML root element');
      }
      break;
    }

    if (lt > pos) {
      const chunk = src.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1]!.text += stripInvalidXml10Chars(decodeXmlEntities(chunk));
      } else if (chunk.trim().length > 0) {
        throw new Error('Unexpected text outside XML root element');
      }
    }

    // Comment <!-- ... -->
    if (src.startsWith('<!--', lt)) {
      const endComment = src.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new Error('Unterminated XML comment');
      }
      pos = endComment + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', lt)) {
      const endCdata = src.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        throw new Error('Unterminated XML CDATA section');
      }
      if (stack.length === 0) {
        throw new Error('CDATA section outside root element');
      }
      stack[stack.length - 1]!.text += stripInvalidXml10Chars(src.slice(lt + 9, endCdata));
      pos = endCdata + 3;
      continue;
    }

    // Processing Instruction <?...?>
    if (src.startsWith('<?', lt)) {
      const endPi = src.indexOf('?>', lt + 2);
      if (endPi === -1) {
        throw new Error('Unterminated XML processing instruction');
      }
      pos = endPi + 2;
      continue;
    }

    // DOCTYPE / declaration <!DOCTYPE ...> (skip safely without expanding entities; only valid in prolog)
    if (src.startsWith('<!', lt)) {
      if (stack.length > 0 || root !== null) {
        throw new Error('XML declaration or DOCTYPE is not allowed inside or after the root element');
      }
      let depth = 1;
      let cursor = lt + 2;
      let inQuote: string | null = null;
      while (cursor < len && depth > 0) {
        if (!inQuote && src.startsWith('<!--', cursor)) {
          const endDeclComment = src.indexOf('-->', cursor + 4);
          if (endDeclComment === -1) {
            throw new Error('Unterminated XML comment inside declaration');
          }
          cursor = endDeclComment + 3;
          continue;
        }
        if (!inQuote && src.startsWith('<?', cursor)) {
          const endDeclPi = src.indexOf('?>', cursor + 2);
          if (endDeclPi === -1) {
            throw new Error('Unterminated XML processing instruction inside declaration');
          }
          cursor = endDeclPi + 2;
          continue;
        }
        const ch = src[cursor]!;
        if (inQuote) {
          if (ch === inQuote) inQuote = null;
        } else if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === '<') {
          depth++;
        } else if (ch === '>') {
          depth--;
        }
        cursor++;
      }
      if (depth !== 0) {
        throw new Error('Unterminated XML declaration');
      }
      pos = cursor;
      continue;
    }

    // Closing tag </tag>
    if (src.startsWith('</', lt)) {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) {
        throw new Error('Unterminated closing tag');
      }
      const closeName = src.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        throw new Error(`Mismatched XML closing tag </${closeName}> (expected </${top?.tag ?? 'none'}>)`);
      }
      pos = gt + 1;
      continue;
    }

    // Opening or self-closing tag <tag attr="val" />
    let cursor = lt + 1;
    while (cursor < len && !/[\s/>]/.test(src[cursor]!)) {
      cursor++;
    }
    const tagName = src.slice(lt + 1, cursor);
    if (!tagName || /["'<=/]/.test(tagName)) {
      throw new Error(`Malformed XML tag at offset ${lt}`);
    }

    const attributes = Object.create(null) as Record<string, string>;
    let selfClosing = false;
    let closedTagHeader = false;
    let attrCount = 0;

    while (cursor < len) {
      const wsStart = cursor;
      while (cursor < len && /\s/.test(src[cursor]!)) cursor++;
      const sawWhitespace = cursor > wsStart;

      if (cursor >= len) {
        throw new Error(`Unterminated XML opening tag <${tagName}>`);
      }
      if (src[cursor] === '>') {
        closedTagHeader = true;
        cursor++;
        break;
      }
      if (src.startsWith('/>', cursor)) {
        selfClosing = true;
        closedTagHeader = true;
        cursor += 2;
        break;
      }

      if (attrCount > 0 && !sawWhitespace) {
        throw new Error(`Missing whitespace between attributes in <${tagName}> at offset ${cursor}`);
      }

      const attrStart = cursor;
      while (cursor < len && !/[\s=/>]/.test(src[cursor]!)) cursor++;
      const attrName = src.slice(attrStart, cursor);
      if (!attrName || /["'<]/.test(attrName)) {
        throw new Error(`Malformed attribute in <${tagName}> at offset ${cursor}`);
      }

      while (cursor < len && /\s/.test(src[cursor]!)) cursor++;
      if (src[cursor] !== '=') {
        throw new Error(`Malformed XML attribute "${attrName}" missing "=" in <${tagName}>`);
      }
      cursor++; // skip '='
      while (cursor < len && /\s/.test(src[cursor]!)) cursor++;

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
      const rawVal = src.slice(valStart, valEnd);
      if (rawVal.includes('<')) {
        throw new Error(`Unescaped "<" in attribute "${attrName}" of <${tagName}>`);
      }
      if (attrName in attributes) {
        throw new Error(`Duplicate attribute "${attrName}" in <${tagName}>`);
      }
      attributes[attrName] = stripInvalidXml10Chars(decodeXmlEntities(rawVal));
      attrCount++;
      cursor = valEnd + 1;
    }

    if (!closedTagHeader) {
      throw new Error(`Unterminated XML opening tag <${tagName}>`);
    }

    const node: XmlNode = {
      tag: tagName,
      attributes,
      children: [],
      text: '',
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else {
      if (root !== null) {
        throw new Error('Multiple XML root elements found');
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
    throw new Error(`Unclosed XML element <${stack[stack.length - 1]!.tag}>`);
  }
  if (!root) {
    throw new Error('No XML root element found');
  }
  return root;
}

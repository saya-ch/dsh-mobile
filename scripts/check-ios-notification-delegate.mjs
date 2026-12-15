import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const routerPath = 'DSHMobilePreview/GatewayNotificationRouter.swift';
const routerLabel = `apps/ios/${routerPath}`;
const requiredCallbacks = ['willPresent', 'didReceive'];

class CheckFailure extends Error {}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Replace Swift comments and string literals with spaces while preserving line breaks
 * so offsets and line numbers remain identical to the original source.
 */
function stripSwiftCommentsAndStrings(source) {
  const out = new Array(source.length);
  const blank = (start, end) => {
    for (let k = start; k < end; k += 1) {
      const ch = source[k];
      out[k] = ch === '\n' || ch === '\r' ? ch : ' ';
    }
  };

  let i = 0;
  function scanString(hashes, multiline) {
    const quote = multiline ? '"""' : '"';
    const start = i;
    i += hashes + quote.length;
    while (i < source.length) {
      if (source.startsWith(quote, i)) {
        let endHashes = 0;
        while (endHashes < hashes && source[i + quote.length + endHashes] === '#') endHashes += 1;
        if (endHashes === hashes) {
          i += quote.length + hashes;
          blank(start, i);
          return;
        }
      }
      if (source[i] === '\\') {
        let escHashes = 0;
        while (escHashes < hashes && source[i + 1 + escHashes] === '#') escHashes += 1;
        if (escHashes === hashes) {
          const after = i + 1 + hashes;
          if (source[after] === '(') {
            i = after + 1;
            let depth = 1;
            while (i < source.length && depth > 0) {
              if (source[i] === '(') { depth += 1; i += 1; }
              else if (source[i] === ')') { depth -= 1; i += 1; }
              else scanCodeToken(true);
            }
            continue;
          }
          i = Math.min(source.length, after + 1);
          continue;
        }
      }
      i += 1;
    }
    blank(start, i);
  }

  function scanCodeToken(inInterpolation = false) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      blank(start, i);
      return;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') { depth += 1; i += 2; }
        else if (source[i] === '*' && source[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      blank(start, i);
      return;
    }
    if (ch === '#' || ch === '"') {
      let hashes = 0;
      while (source[i + hashes] === '#') hashes += 1;
      if (source[i + hashes] === '"') {
        const multiline = source.startsWith('"""', i + hashes);
        scanString(hashes, multiline);
        return;
      }
    }
    if (!inInterpolation) out[i] = ch;
    i += 1;
  }

  while (i < source.length) scanCodeToken(false);
  return out.join('');
}

function findMatchingDelimiter(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(text) {
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '<') angle += 1;
    else if (ch === '>' && text[i - 1] !== '-') angle = Math.max(0, angle - 1);
    else if (ch === ',' && paren === 0 && bracket === 0 && angle === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Source check for apps/ios/DSHMobilePreview/GatewayNotificationRouter.swift only. It proves that
 * every userNotificationCenter(_:willPresent:) and userNotificationCenter(_:didReceive:) delegate
 * method in that one file declares a withCompletionHandler parameter and that none is declared
 * `async`. That is all it proves. It cannot tell on which thread a completion handler runs: a
 * synchronous method that calls its completion inline from a background thread passes, and so does
 * a method that delegates through a helper. MainThreadAnswer's hosted tests carry that part.
 */
export function checkIosNotificationDelegate(routerSource) {
  const stripped = stripSwiftCommentsAndStrings(routerSource);
  const failures = [];
  const seen = new Set();
  const declPattern = /\bfunc\s+userNotificationCenter\s*\(/g;

  for (const match of stripped.matchAll(declPattern)) {
    const declLine = lineNumberAt(routerSource, match.index);
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingDelimiter(stripped, openParen, '(', ')');
    if (closeParen < 0) {
      failures.push(`${routerLabel}:${declLine}: Unterminated parameter list in userNotificationCenter declaration.`);
      continue;
    }

    const params = splitTopLevelCommas(stripped.slice(openParen + 1, closeParen));
    const kindMatch = params[1] ? /^\s*(willPresent|didReceive)\b/.exec(params[1]) : null;
    if (!kindMatch) continue;
    const kind = kindMatch[1];
    // Two declarations under mutually exclusive `#if` conditions are legitimate; the compiler
    // rejects a real duplicate, so this check does not.
    seen.add(kind);

    if (!params.some(param => /^\s*withCompletionHandler(?:\s+[A-Za-z_]\w*)?\s*:/.test(param))) {
      failures.push(`${routerLabel}:${declLine}: userNotificationCenter(_:${kind}:) does not declare a withCompletionHandler parameter.`);
      continue;
    }

    const openBrace = stripped.indexOf('{', closeParen + 1);
    if (openBrace < 0) {
      failures.push(`${routerLabel}:${declLine}: Could not find the body of userNotificationCenter(_:${kind}:), so cannot check whether it is declared async.`);
      continue;
    }

    const signatureSuffix = stripped.slice(closeParen + 1, openBrace);
    const asyncMatch = /\basync\b/.exec(signatureSuffix);
    if (asyncMatch) {
      const asyncLine = lineNumberAt(routerSource, closeParen + 1 + asyncMatch.index);
      failures.push(`${routerLabel}:${asyncLine}: userNotificationCenter(_:${kind}:) is declared async.`);
    }
  }

  for (const kind of requiredCallbacks) {
    if (!seen.has(kind)) {
      failures.push(`${routerLabel}: No userNotificationCenter(_:${kind}:) delegate method is declared in this file.`);
    }
  }

  if (failures.length > 0) {
    throw new CheckFailure(failures.join('\n'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = relativePath => {
    try {
      return readFileSync(new URL(`../apps/ios/${relativePath}`, import.meta.url), 'utf8');
    } catch {
      throw new CheckFailure(`Could not read apps/ios/${relativePath}.`);
    }
  };
  try {
    checkIosNotificationDelegate(read(routerPath));
    console.log(`iOS notification delegate: userNotificationCenter(_:willPresent:) and userNotificationCenter(_:didReceive:) in apps/ios/${routerPath} each declare a withCompletionHandler parameter and neither is declared async.`);
  } catch (error) {
    console.error(`iOS notification delegate source check failed:\n${error instanceof CheckFailure ? error.message : 'Could not read the declarations.'}`);
    process.exitCode = 1;
  }
}

// Reads a shell step and says whether it fails when a chosen check fails.
// No dependencies. Runs in the browser and in Node.

const PASS = 0;
const FAIL = 1;

const BASE_OPTIONS = {
  github: { shell: 'bash', errexit: true, pipefail: false },
  'github-bash': { shell: 'bash', errexit: true, pipefail: true },
  package: { shell: 'dash', errexit: false, pipefail: false },
};

const CONDITIONAL_COMMANDS = new Set([
  'test',
  '[',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'diff',
  'cmp',
  'which',
  'type',
]);

// ---------------------------------------------------------------------------
// Reading the wrapper around the step: a workflow run: value or a package.json line

function firstWorkflowExpression(source) {
  const match = source.match(/\$\{\{[\s\S]*?\}\}/);
  return match ? match[0] : null;
}

function tokenHasExpression(token) {
  return Boolean(token && typeof token.raw === 'string' && token.raw.includes('${{'));
}

function nodeHasExpression(node) {
  if (!node) return false;
  if (Array.isArray(node)) return node.some(nodeHasExpression);
  if (node.type === 'simple') return node.wordTokens.some(tokenHasExpression);
  if (node.type === 'conditional') return node.tokens.some(tokenHasExpression);
  switch (node.type) {
    case 'list':
      return node.items.some(nodeHasExpression);
    case 'andor':
      return nodeHasExpression(node.first)
        || node.rest.some((item) => nodeHasExpression(item.pipeline));
    case 'pipeline':
      return node.commands.some(nodeHasExpression);
    case 'background':
      return nodeHasExpression(node.command);
    case 'group':
    case 'subshell':
      return nodeHasExpression(node.body);
    case 'if':
      return node.clauses.some((clause) => nodeHasExpression(clause.cond) || nodeHasExpression(clause.body))
        || nodeHasExpression(node.elseBody);
    case 'while':
      return nodeHasExpression(node.cond) || nodeHasExpression(node.body);
    case 'for':
      return (node.words ? node.words.some(tokenHasExpression) : false)
        || nodeHasExpression(node.body);
    case 'case':
      return tokenHasExpression(node.word)
        || node.arms.some((arm) => arm.patterns.some(tokenHasExpression) || nodeHasExpression(arm.body));
    case 'function':
      return nodeHasExpression(node.body);
    default:
      return false;
  }
}

function unwrapStep(step) {
  if (typeof step !== 'string') throw new Error('Step must be a string.');

  const runMatch = step.match(/^[ \t]*(?:-[ \t]+)?run[ \t]*:[ \t]*/);
  if (runMatch) {
    const keyLineStart = runMatch[0].length;
    const firstLineEnd = step.indexOf('\n');
    const lineEnd = firstLineEnd === -1 ? step.length : firstLineEnd;
    const rest = step.slice(keyLineStart, lineEnd).replace(/\r$/, '');
    const trimmed = rest.trim();

    const isBlockScalar = /^[|>][+-]?\d?$/.test(trimmed);
    if (isBlockScalar || (trimmed === '' && firstLineEnd !== -1)) {
      const baseIndent = (runMatch[0].match(/^[ \t]*/) || [''])[0].length;
      const lines = firstLineEnd === -1 ? [] : step.slice(firstLineEnd + 1).split('\n');
      const gathered = [];
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        if (line.trim() === '') {
          gathered.push('');
          continue;
        }
        const indent = (line.match(/^[ \t]*/) || [''])[0].length;
        if (indent <= baseIndent) break;
        gathered.push(line);
      }
      while (gathered.length && gathered[gathered.length - 1].trim() === '') {
        gathered.pop();
      }
      let indent = Infinity;
      for (const line of gathered) {
        if (line.trim() === '') continue;
        const n = (line.match(/^[ \t]*/) || [''])[0].length;
        if (n < indent) indent = n;
      }
      if (!Number.isFinite(indent)) indent = 0;
      const content = gathered.map((line) => line.slice(Math.min(indent, line.length)));

      if (isBlockScalar && trimmed.startsWith('|')) {
        return { source: content.join('\n'), error: null };
      }
      return { source: foldYamlLines(content), error: null };
    }

    let source = rest.trim();
    if (source.startsWith('"')) {
      try {
        const parsed = JSON.parse(source);
        if (typeof parsed === 'string') source = parsed;
      } catch {
        // Not valid JSON; let the shell parser report the broken quote.
      }
    } else if (source.startsWith("'")) {
      if (source.length >= 2 && source.endsWith("'")) {
        source = source.slice(1, -1).replace(/''/g, "'");
      }
    } else {
      source = source.replace(/[ \t]+#.*$/, '').trim();
    }
    return { source, error: null };
  }

  const packageMatch = step.trim().match(/^("(?:[^"\\]|\\.)*")[ \t]*:[ \t]*("(?:[^"\\]|\\.)*")[ \t]*,?$/);
  if (packageMatch) {
    try {
      const value = JSON.parse(packageMatch[2]);
      if (typeof value === 'string') return { source: value, error: null };
    } catch {
      // Fall through and let the shell parser see it as text.
    }
  }

  return { source: step, error: null };
}

function foldYamlLines(lines) {
  const out = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) {
      out.push(paragraph.join(' '));
      paragraph = [];
    }
  };
  for (const line of lines) {
    const text = line.trim();
    if (text === '') {
      flush();
      out.push('');
    } else {
      paragraph.push(text);
    }
  }
  flush();
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Lexer

class StepError extends Error {
  constructor(message, position) {
    super(message);
    this.position = position ?? 0;
  }
}

function isWordDelimiter(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
    || ch === ';' || ch === '&' || ch === '|'
    || ch === '<' || ch === '>' || ch === '(' || ch === ')';
}

function lex(source, shell = 'bash') {
  const dash = shell === 'dash';
  const tokens = [];
  let i = 0;
  let error = null;
  const pendingHeredocs = [];
  let awaitingHeredoc = null;

  const fail = (message, position) => {
    if (!error) error = new StepError(message, position);
  };

  const readRedir = (start) => {
    let j = start;
    while (j < source.length && /[0-9]/.test(source[j])) j++;
    const c = source[j];
    if (c === '<') {
      if (source.startsWith('<<<', j)) j += 3;
      else if (source.startsWith('<<-', j)) j += 3;
      else if (source.startsWith('<<', j)) j += 2;
      else if (source.startsWith('<>', j)) j += 2;
      else if (source.startsWith('<&', j)) j += 2;
      else j += 1;
    } else if (c === '>') {
      if (source.startsWith('>>', j)) j += 2;
      else if (source.startsWith('>|', j)) j += 2;
      else if (source.startsWith('>&', j)) j += 2;
      else j += 1;
    } else if (source.startsWith('&>>', j)) {
      j += 3;
    } else if (source.startsWith('&>', j)) {
      j += 2;
    } else {
      return null;
    }
    return j;
  };

  const readQuotedForScan = (quote, start) => {
    let j = start + 1;
    if (quote === "'") {
      while (j < source.length && source[j] !== "'") j++;
      return j < source.length ? j + 1 : source.length;
    }
    while (j < source.length) {
      if (source[j] === '\\') { j += 2; continue; }
      if (source[j] === '"') return j + 1;
      if (source[j] === '`') {
        j = readBacktickForScan(j);
        continue;
      }
      j++;
    }
    return source.length;
  };

  const readBacktickForScan = (start) => {
    let j = start + 1;
    while (j < source.length) {
      if (source[j] === '\\') { j += 2; continue; }
      if (source[j] === '`') return j + 1;
      j++;
    }
    return source.length;
  };

  const readCommandSubstitution = (start) => {
    // start points at '(' after '$'
    let j = start + 1;
    let depth = 1;
    while (j < source.length) {
      const c = source[j];
      if (c === '\\') { j += 2; continue; }
      if (c === "'" || c === '"') {
        j = readQuotedForScan(c, j);
        continue;
      }
      if (c === '`') {
        j = readBacktickForScan(j);
        continue;
      }
      if (c === '(') { depth++; j++; continue; }
      if (c === ')') {
        depth--;
        if (depth === 0) {
          return { inner: source.slice(start + 1, j), end: j + 1 };
        }
        j++;
        continue;
      }
      j++;
    }
    return null;
  };

  const readParameterExpansion = (start) => {
    // start points at '{' after '$'
    let j = start + 1;
    let depth = 1;
    while (j < source.length) {
      const c = source[j];
      if (c === '\\') { j += 2; continue; }
      if (c === "'" || c === '"') {
        j = readQuotedForScan(c, j);
        continue;
      }
      if (c === '{') { depth++; j++; continue; }
      if (c === '}') {
        depth--;
        if (depth === 0) return j + 1;
        j++;
        continue;
      }
      j++;
    }
    return -1;
  };

  const collectSubstsInExpansion = (start, end, substs) => {
    let j = start;
    while (j < end) {
      const c = source[j];
      if (c === '\\') { j += 2; continue; }
      if (c === "'") {
        j = Math.min(readQuotedForScan("'", j), end);
        continue;
      }
      if (c === '"') {
        let k = j + 1;
        while (k < end) {
          const d = source[k];
          if (d === '\\') { k += 2; continue; }
          if (d === '"') { k++; break; }
          if (d === '`') {
            const sub = readBacktick(k);
            if (sub) { substs.push({ source: sub.inner, position: k }); k = sub.end; continue; }
            k = end;
            continue;
          }
          if (d === '$') {
            if (source[k + 1] === '(' && source[k + 2] !== '(') {
              const sub = readCommandSubstitution(k + 1);
              if (sub) { substs.push({ source: sub.inner, position: k }); k = sub.end; continue; }
            } else if (source[k + 1] === '{') {
              const close = readParameterExpansion(k + 1);
              if (close !== -1 && close <= end) {
                collectSubstsInExpansion(k + 2, close - 1, substs);
                k = close;
                continue;
              }
            }
          }
          k++;
        }
        j = k;
        continue;
      }
      if (c === '`') {
        const sub = readBacktick(j);
        if (sub) { substs.push({ source: sub.inner, position: j }); j = sub.end; continue; }
        j++;
        continue;
      }
      if (c === '$') {
        if (source[j + 1] === '(' && source[j + 2] !== '(') {
          const sub = readCommandSubstitution(j + 1);
          if (sub) { substs.push({ source: sub.inner, position: j }); j = sub.end; continue; }
        } else if (source[j + 1] === '{') {
          const close = readParameterExpansion(j + 1);
          if (close !== -1 && close <= end) {
            collectSubstsInExpansion(j + 2, close - 1, substs);
            j = close;
            continue;
          }
        }
      }
      j++;
    }
  };

  const readBacktick = (start) => {
    let j = start + 1;
    let inner = '';
    while (j < source.length) {
      const c = source[j];
      if (c === '\\') {
        const next = source[j + 1];
        if (next === '`' || next === '$' || next === '\\') {
          inner += next;
          j += 2;
          continue;
        }
        inner += c;
        j++;
        continue;
      }
      if (c === '`') {
        return { inner, end: j + 1 };
      }
      inner += c;
      j++;
    }
    return null;
  };

  const readWord = (start) => {
    let j = start;
    const parts = [];
    const substs = [];
    let quoted = false;
    let dynamic = false;
    let literalText = '';
    let staticSoFar = true;

    const addLiteral = (text) => {
      if (!text) return;
      const last = parts[parts.length - 1];
      if (last && last.kind === 'plain') last.text += text;
      else parts.push({ kind: 'plain', text });
      if (staticSoFar) literalText += text;
    };

    while (j < source.length && !isWordDelimiter(source[j])) {
      const ch = source[j];

      if (ch === "'") {
        quoted = true;
        const end = source.indexOf("'", j + 1);
        if (end === -1) {
          fail('single quote is not closed', j);
          return { token: null, end: source.length };
        }
        const text = source.slice(j + 1, end);
        parts.push({ kind: 'sq', text });
        if (staticSoFar) literalText += text;
        j = end + 1;
        continue;
      }

      if (ch === '"') {
        quoted = true;
        const quoteStart = j;
        j++;
        let closed = false;
        while (j < source.length) {
          const c = source[j];
          if (c === '"') {
            j++;
            closed = true;
            break;
          }
          if (c === '\\') {
            const next = source[j + 1];
            if (next === undefined) {
              j++;
              break;
            }
            if (next === '$' || next === '`' || next === '"' || next === '\\') {
              parts.push({ kind: 'esc', text: next });
              if (staticSoFar) literalText += next;
              j += 2;
              continue;
            }
            if (next === '\n') {
              j += 2;
              continue;
            }
            parts.push({ kind: 'plain', text: '\\' });
            if (staticSoFar) literalText += '\\';
            j++;
            continue;
          }
          if (c === '$') {
            const consumed = readDollar(j, parts, substs, () => { dynamic = true; staticSoFar = false; });
            if (consumed === null) {
              j = source.length;
              break;
            }
            if (consumed === j + 1) {
              parts.push({ kind: 'dq', text: '$' });
              if (staticSoFar) literalText += '$';
              j++;
            } else {
              j = consumed;
            }
            continue;
          }
          if (c === '`') {
            const sub = readBacktick(j);
            if (!sub) {
              fail('backtick command is not closed', j);
              return { token: null, end: source.length };
            }
            dynamic = true;
            staticSoFar = false;
            substs.push({ source: sub.inner, position: j });
            parts.push({ kind: 'subst', raw: source.slice(j, sub.end) });
            j = sub.end;
            continue;
          }
          parts.push({ kind: 'dq', text: c });
          if (staticSoFar) literalText += c;
          j++;
        }
        if (!closed) {
          fail('double quote is not closed', quoteStart);
          return { token: null, end: source.length };
        }
        continue;
      }

      if (ch === '\\') {
        quoted = true;
        const next = source[j + 1];
        if (next === undefined) {
          fail('line ends with a backslash', j);
          return { token: null, end: source.length };
        }
        if (next === '\n') {
          j += 2;
          continue;
        }
        parts.push({ kind: 'esc', text: next });
        if (staticSoFar) literalText += next;
        j += 2;
        continue;
      }

      if (ch === '$') {
        const consumed = readDollar(j, parts, substs, () => { dynamic = true; staticSoFar = false; });
        if (consumed === null) {
          j = source.length;
          break;
        }
        if (consumed === j + 1) {
          addLiteral('$');
          j++;
        } else {
          j = consumed;
        }
        continue;
      }

      if (ch === '`') {
        const sub = readBacktick(j);
        if (!sub) {
          fail('backtick command is not closed', j);
          return { token: null, end: source.length };
        }
        dynamic = true;
        staticSoFar = false;
        substs.push({ source: sub.inner, position: j });
        parts.push({ kind: 'subst', raw: source.slice(j, sub.end) });
        j = sub.end;
        continue;
      }

      addLiteral(ch);
      j++;
    }

    if (j === start) return { token: null, end: j };
    const raw = source.slice(start, j);
    const staticValue = dynamic ? null : literalText;
    const pure = !quoted && !dynamic && raw === staticValue;
    const firstPart = parts[0];
    let isAssignment = false;
    if (firstPart && firstPart.kind === 'plain') {
      isAssignment = /^[A-Za-z_][A-Za-z0-9_]*(\+)?=/.test(firstPart.text);
    }
    return {
      token: {
        type: 'word',
        raw,
        parts,
        staticValue,
        pure,
        quoted,
        isAssignment,
        substs,
        position: start,
      },
      end: j,
    };
  };

  const readDollar = (start, parts, substs, markDynamic) => {
    const next = source[start + 1];
    if (next === '(') {
      if (source[start + 2] === '(') {
        // Arithmetic expansion: skip balanced parens, no commands.
        let j = start + 3;
        let depth = 2;
        while (j < source.length && depth > 0) {
          if (source[j] === '\\') { j += 2; continue; }
          if (source[j] === '(') depth++;
          else if (source[j] === ')') depth--;
          j++;
        }
        if (depth > 0) {
          fail('arithmetic expansion is not closed', start);
          return null;
        }
        markDynamic();
        parts.push({ kind: 'exp', raw: source.slice(start, j) });
        return j;
      }
      const sub = readCommandSubstitution(start + 1);
      if (!sub) {
        fail('command substitution `$(` is not closed', start);
        return null;
      }
      markDynamic();
      substs.push({ source: sub.inner, position: start });
      parts.push({ kind: 'subst', raw: source.slice(start, sub.end) });
      return sub.end;
    }
    if (next === '{') {
      const end = readParameterExpansion(start + 1);
      if (end === -1) {
        fail('parameter expansion `${` is not closed', start);
        return null;
      }
      collectSubstsInExpansion(start + 2, end - 1, substs);
      markDynamic();
      parts.push({ kind: 'exp', raw: source.slice(start, end) });
      return end;
    }
    if (next !== undefined && /[A-Za-z0-9_@*?#!$-]/.test(next)) {
      let j = start + 1;
      if (/[A-Za-z_]/.test(next)) {
        while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j++;
      } else {
        j++;
      }
      markDynamic();
      parts.push({ kind: 'exp', raw: source.slice(start, j) });
      return j;
    }
    return start + 1;
  };

  const consumeHeredocs = () => {
    for (const doc of pendingHeredocs) {
      if (!doc.delimiter) {
        fail('here-document has no end marker', doc.position);
        return;
      }
      const delimiter = doc.delimiter;
      let found = false;
      while (i <= source.length) {
        let end = source.indexOf('\n', i);
        const lineEnd = end === -1 ? source.length : end;
        let line = source.slice(i, lineEnd).replace(/\r$/, '');
        if (doc.stripTabs) line = line.replace(/^\t+/, '');
        i = end === -1 ? source.length : end + 1;
        if (line === delimiter) {
          found = true;
          break;
        }
        if (end === -1) break;
      }
      if (!found) {
        fail(`here-document \`${delimiter}\` is not closed`, doc.position);
        return;
      }
    }
    pendingHeredocs.length = 0;
  };

  while (i < source.length && !error) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\\' && source[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'op', raw: '\n', position: i });
      i++;
      consumeHeredocs();
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < source.length && /[0-9]/.test(source[j])) j++;
      if (source[j] === '<' || source[j] === '>') {
        const end = readRedir(i);
        if (end !== null) {
          const raw = source.slice(i, end);
          tokens.push({ type: 'redir', raw, position: i });
          if (raw.endsWith('<<') || raw.endsWith('<<-')) {
            const doc = { delimiter: null, stripTabs: raw.endsWith('<<-'), position: i };
            pendingHeredocs.push(doc);
            awaitingHeredoc = doc;
          }
          i = end;
          continue;
        }
      }
    }

    if ((ch === '<' || ch === '>') || (!dash && ch === '&' && source[i + 1] === '>')) {
      const end = readRedir(i);
      if (end !== null) {
        const raw = source.slice(i, end);
        tokens.push({ type: 'redir', raw, position: i });
        if (raw.endsWith('<<') || raw.endsWith('<<-')) {
          const doc = { delimiter: null, stripTabs: raw.endsWith('<<-'), position: i };
          pendingHeredocs.push(doc);
          awaitingHeredoc = doc;
        }
        i = end;
        continue;
      }
    }

    const two = source.slice(i, i + 2);
    const three = source.slice(i, i + 3);
    if (three === ';;&') {
      tokens.push({ type: 'op', raw: ';;&', position: i });
      i += 3;
      continue;
    }
    if (two === '&&' || two === '||' || two === '|&' || two === ';;' || two === ';&') {
      tokens.push({ type: 'op', raw: two, position: i });
      i += 2;
      continue;
    }
    if (ch === '|' || ch === '&' || ch === ';' || ch === '(' || ch === ')') {
      tokens.push({ type: 'op', raw: ch, position: i });
      i++;
      continue;
    }

    const { token, end } = readWord(i);
    if (error) break;
    if (!token) {
      if (!error) fail(`unexpected character \`${source[i]}\``, i);
      break;
    }
    tokens.push(token);
    if (awaitingHeredoc) {
      awaitingHeredoc.delimiter = token.staticValue !== null
        ? token.staticValue
        : token.raw.replace(/['"\\]/g, '');
      awaitingHeredoc = null;
    }
    i = end;
  }

  return { tokens, error };
}

// ---------------------------------------------------------------------------
// Parser

class ParseError extends StepError {}

class Parser {
  constructor(tokens, source, collect, shell = 'bash') {
    this.tokens = tokens;
    this.source = source;
    this.pos = 0;
    this.collect = collect;
    this.shell = shell;
    this.collected = [];
    this.seen = new Set();
    this.nestedError = null;
  }

  peek(offset = 0) {
    return this.tokens[this.pos + offset] || null;
  }

  advance() {
    return this.tokens[this.pos++];
  }

  atEnd() {
    return this.pos >= this.tokens.length;
  }

  isOp(token, raw) {
    return Boolean(token && token.type === 'op' && token.raw === raw);
  }

  isPlain(token, raw) {
    return Boolean(token && token.type === 'word' && token.pure && token.raw === raw);
  }

  parseProgram() {
    const list = this.parseList([], []);
    if (!this.atEnd()) {
      const token = this.peek();
      throw new ParseError(`unexpected \`${token.raw}\``, token.position);
    }
    return list;
  }

  parseList(stopWords = [], stopOps = []) {
    const items = [];
    const isStop = () => {
      const token = this.peek();
      if (!token) return true;
      if (token.type === 'op' && stopOps.includes(token.raw)) return true;
      if (token.type === 'word' && token.pure && stopWords.includes(token.raw)) return true;
      return false;
    };

    while (!this.atEnd()) {
      while (this.isOp(this.peek(), '\n') || this.isOp(this.peek(), ';')) this.advance();
      if (this.atEnd() || isStop()) break;
      const token = this.peek();
      if (this.isOp(token, ')') || this.isOp(token, '}')) {
        throw new ParseError(`unexpected \`${token.raw}\``, token.position);
      }

      let node = this.parseAndOr();
      if (this.isOp(this.peek(), '&')) {
        this.advance();
        node = { type: 'background', command: node };
      } else if (this.isOp(this.peek(), ';') || this.isOp(this.peek(), '\n')) {
        while (this.isOp(this.peek(), ';') || this.isOp(this.peek(), '\n')) this.advance();
      } else if (!this.atEnd() && !isStop()) {
        const next = this.peek();
        if (!this.isOp(next, ')') && !this.isOp(next, '}')) {
          throw new ParseError(`unexpected \`${next.raw}\``, next.position);
        }
      }
      items.push(node);
    }
    return { type: 'list', items };
  }

  parseAndOr() {
    const first = this.parsePipeline();
    const rest = [];
    while (this.isOp(this.peek(), '&&') || this.isOp(this.peek(), '||')) {
      const operator = this.advance();
      const op = operator.raw;
      const next = this.peek();
      if (!next || (next.type === 'op' && [';', '\n', '&', '|', '|&', '&&', '||', ')'].includes(next.raw))) {
        throw new ParseError(`\`${op}\` has no command after it`, operator.position);
      }
      const pipeline = this.parsePipeline();
      rest.push({ op, pipeline });
    }
    if (!rest.length) return first;
    return { type: 'andor', first, rest };
  }

  parsePipeline() {
    let negate = false;
    while (this.isPlain(this.peek(), '!')) {
      negate = !negate;
      this.advance();
    }
    if (this.atEnd() || this.isOp(this.peek(), ';') || this.isOp(this.peek(), '\n')) {
      throw new ParseError('pipeline has no command', this.source.length);
    }
    const commands = [this.parseCommand()];
    while (this.isOp(this.peek(), '|') || this.isOp(this.peek(), '|&')) {
      const op = this.advance();
      if (this.atEnd() || this.isOp(this.peek(), ';') || this.isOp(this.peek(), '\n')) {
        throw new ParseError(`\`${op.raw}\` has no command after it`, op.position);
      }
      commands.push(this.parseCommand());
    }
    return { type: 'pipeline', negate, commands };
  }

  parseCommand() {
    const token = this.peek();
    if (!token) throw new ParseError('command expected', this.source.length);

    if (this.isOp(token, '(')) {
      this.advance();
      const body = this.parseList([], [')']);
      if (!this.isOp(this.peek(), ')')) {
        throw new ParseError('`(` is not closed', token.position);
      }
      this.advance();
      return { type: 'subshell', body };
    }

    if (this.isPlain(token, '{')) {
      this.advance();
      const body = this.parseList(['}'], []);
      if (!this.isPlain(this.peek(), '}')) {
        throw new ParseError('`{` is not closed', token.position);
      }
      this.advance();
      return { type: 'group', body };
    }

    if (this.isPlain(token, 'if')) return this.parseIf();
    if (this.isPlain(token, 'while') || this.isPlain(token, 'until')) return this.parseWhile();
    if (this.isPlain(token, 'for')) return this.parseFor();
    if (this.isPlain(token, 'case')) return this.parseCase();
    if (this.isPlain(token, '[[')) return this.parseDoubleBracket();
    if (this.isPlain(token, 'function')) return this.parseFunctionKeyword();

    if (token.type === 'word'
      && this.isOp(this.peek(1), '(')
      && this.isOp(this.peek(2), ')')) {
      this.advance();
      this.advance();
      this.advance();
      const body = this.parseCommand();
      return { type: 'function', name: token.staticValue ?? token.raw, body };
    }

    if (token.type === 'word' && token.pure
      && ['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', 'in', '}'].includes(token.raw)) {
      throw new ParseError(`unexpected \`${token.raw}\``, token.position);
    }
    if (this.isPlain(token, '!')) {
      throw new ParseError('unexpected `!`', token.position);
    }
    if (this.isOp(token, ')') || this.isOp(token, '}')) {
      throw new ParseError(`unexpected \`${token.raw}\``, token.position);
    }
    return this.parseSimple();
  }

  parseIf() {
    const start = this.advance();
    const clauses = [];
    for (;;) {
      const cond = this.parseList(['then'], []);
      if (!this.isPlain(this.peek(), 'then')) {
        throw new ParseError('`if` has no `then`', this.peek()?.position ?? start.position);
      }
      this.advance();
      const body = this.parseList(['elif', 'else', 'fi'], []);
      clauses.push({ cond, body });
      if (this.isPlain(this.peek(), 'elif')) {
        this.advance();
        continue;
      }
      break;
    }
    let elseBody = null;
    if (this.isPlain(this.peek(), 'else')) {
      this.advance();
      elseBody = this.parseList(['fi'], []);
    }
    if (!this.isPlain(this.peek(), 'fi')) {
      throw new ParseError('`if` has no `fi`', this.peek()?.position ?? this.source.length);
    }
    this.advance();
    return { type: 'if', clauses, elseBody };
  }

  parseWhile() {
    const keyword = this.advance();
    const until = keyword.raw === 'until';
    const cond = this.parseList(['do'], []);
    if (!this.isPlain(this.peek(), 'do')) {
      throw new ParseError(`\`${keyword.raw}\` has no \`do\``, this.peek()?.position ?? this.source.length);
    }
    this.advance();
    const body = this.parseList(['done'], []);
    if (!this.isPlain(this.peek(), 'done')) {
      throw new ParseError(`\`${keyword.raw}\` has no \`done\``, this.peek()?.position ?? this.source.length);
    }
    this.advance();
    return { type: 'while', until, cond, body };
  }

  parseFor() {
    const start = this.advance();
    const nameToken = this.peek();
    if (!nameToken || nameToken.type !== 'word') {
      throw new ParseError('`for` has no name', this.peek()?.position ?? start.position);
    }
    this.advance();
    let words = null;
    if (this.isPlain(this.peek(), 'in')) {
      this.advance();
      words = [];
      while (!this.atEnd()
        && !this.isOp(this.peek(), ';')
        && !this.isOp(this.peek(), '\n')
        && !this.isPlain(this.peek(), 'do')) {
        const token = this.peek();
        if (token.type !== 'word') {
          throw new ParseError(`unexpected \`${token.raw}\` in \`for\``, token.position);
        }
        words.push(this.advance());
      }
    }
    while (this.isOp(this.peek(), ';') || this.isOp(this.peek(), '\n')) this.advance();
    if (!this.isPlain(this.peek(), 'do')) {
      throw new ParseError('`for` has no `do`', this.peek()?.position ?? this.source.length);
    }
    this.advance();
    if (this.collect) this.noteWords(words || []);
    const body = this.parseList(['done'], []);
    if (!this.isPlain(this.peek(), 'done')) {
      throw new ParseError('`for` has no `done`', this.peek()?.position ?? this.source.length);
    }
    this.advance();
    return { type: 'for', name: nameToken.staticValue ?? nameToken.raw, words, body };
  }

  parseCase() {
    const start = this.advance();
    const wordToken = this.peek();
    if (!wordToken || wordToken.type !== 'word') {
      throw new ParseError('`case` has no word', this.peek()?.position ?? start.position);
    }
    this.advance();
    if (this.collect) this.noteWords([wordToken]);
    while (this.isOp(this.peek(), '\n')) this.advance();
    if (!this.isPlain(this.peek(), 'in')) {
      throw new ParseError('`case` has no `in`', this.peek()?.position ?? this.source.length);
    }
    this.advance();
    const arms = [];
    let closed = false;
    while (!this.atEnd()) {
      while (this.isOp(this.peek(), '\n')) this.advance();
      if (this.isPlain(this.peek(), 'esac')) {
        this.advance();
        closed = true;
        break;
      }
      if (this.isOp(this.peek(), '(')) this.advance();
      const patterns = [];
      while (!this.atEnd() && !this.isOp(this.peek(), ')')) {
        const token = this.advance();
        if (this.isOp(token, '|')) continue;
        if (token.type !== 'word') {
          throw new ParseError(`unexpected \`${token.raw}\` in case pattern`, token.position);
        }
        patterns.push(token);
      }
      if (!this.isOp(this.peek(), ')')) {
        throw new ParseError('case pattern has no `)`', this.peek()?.position ?? this.source.length);
      }
      this.advance();
      if (this.collect) this.noteWords(patterns);
      const body = this.parseList(['esac'], [';;', ';&', ';;&']);
      let terminator = null;
      if (this.isOp(this.peek(), ';;') || this.isOp(this.peek(), ';&') || this.isOp(this.peek(), ';;&')) {
        terminator = this.advance().raw;
      }
      arms.push({ patterns, body, terminator });
      if (this.isPlain(this.peek(), 'esac')) {
        this.advance();
        closed = true;
        break;
      }
    }
    if (!closed) throw new ParseError('`case` has no `esac`', this.peek()?.position ?? this.source.length);
    return { type: 'case', word: wordToken, arms };
  }

  parseDoubleBracket() {
    const start = this.advance();
    const tokens = [start];
    let closed = false;
    while (!this.atEnd()) {
      const token = this.advance();
      tokens.push(token);
      if (this.isPlain(token, ']]')) {
        closed = true;
        break;
      }
    }
    if (!closed) {
      throw new ParseError('`[[` is not closed', start.position);
    }
    const command = tokens.map((token) => token.raw).join(' ');
    const node = { type: 'conditional', command, tokens };
    if (this.collect) this.noteConditional(node);
    return node;
  }

  parseFunctionKeyword() {
    const start = this.advance();
    const nameToken = this.peek();
    if (!nameToken || nameToken.type !== 'word') {
      throw new ParseError('`function` has no name', this.peek()?.position ?? start.position);
    }
    this.advance();
    if (this.isOp(this.peek(), '(')) {
      this.advance();
      if (!this.isOp(this.peek(), ')')) {
        throw new ParseError('function name has no `)`', this.peek()?.position ?? start.position);
      }
      this.advance();
    }
    while (this.isOp(this.peek(), '\n')) this.advance();
    if (this.atEnd()) throw new ParseError('function has no body', this.source.length);
    const body = this.parseCommand();
    return { type: 'function', name: nameToken.staticValue ?? nameToken.raw, body };
  }

  parseSimple() {
    const words = [];
    const assignments = [];
    const redirs = [];
    const wordTokens = [];

    while (!this.atEnd()) {
      const token = this.peek();
      if (token.type === 'redir') {
        this.advance();
        const target = this.peek();
        if (!target || target.type !== 'word') {
          throw new ParseError(`redirection \`${token.raw}\` has no target`, token.position);
        }
        this.advance();
        redirs.push({ op: token.raw, target });
        wordTokens.push(target);
        continue;
      }
      if (token.type === 'op') {
        if ([';', '\n', '&&', '||', '|', '|&', '&', ')', ';;', ';&', ';;&'].includes(token.raw)) {
          break;
        }
        throw new ParseError(`unexpected \`${token.raw}\``, token.position);
      }
      this.advance();
      wordTokens.push(token);
      if (words.length === 0 && token.isAssignment) assignments.push(token);
      else words.push(token);
    }

    if (words.length === 0 && assignments.length === 0 && redirs.length === 0) {
      const token = this.peek();
      throw new ParseError(`unexpected \`${token ? token.raw : 'end'}\``, token?.position ?? this.source.length);
    }

    const node = { type: 'simple', words, assignments, redirs, wordTokens };
    if (this.collect) this.noteSimple(node);
    return node;
  }

  noteWords(tokens) {
    for (const token of tokens) {
      if (!token || token.type !== 'word') continue;
      for (const sub of token.substs) {
        this.noteNested(sub.source, '', sub.position, this.shell);
      }
    }
  }

  noteSimple(node) {
    const command = simpleCommandString(node);
    const events = [];
    if (command !== null) {
      events.push({
        position: node.words[0].position,
        kind: 'command',
        command,
      });
    }
    for (const token of node.wordTokens) {
      for (const sub of token.substs) {
        events.push({
          position: sub.position ?? token.position,
          kind: 'nested',
          source: sub.source,
          prefix: '',
          outerPosition: token.position,
          shell: this.shell,
        });
      }
    }
    if (command !== null) {
      const inner = analyzeShellCommand(node);
      if (inner && inner.type === 'inner' && !inner.dynamic) {
        events.push({
          position: node.words[0].position + 0.5,
          kind: 'nested',
          source: inner.source,
          prefix: `in \`${inner.program} -c\``,
          outerPosition: node.words[0].position,
          shell: inner.shell,
        });
      }
    }
    events.sort((a, b) => a.position - b.position);
    for (const event of events) {
      if (event.kind === 'command') this.addCommand(event.command);
      else this.noteNested(event.source, event.prefix, event.outerPosition, event.shell ?? this.shell);
    }
  }

  noteConditional(node) {
    this.addCommand(node.command);
    this.noteWords(node.tokens);
  }

  noteNested(source, prefix, position, shell = 'bash') {
    const parsed = parseShellWithAst(source, true, shell);
    for (const command of parsed.collected) this.addCommand(command);
    if (parsed.error && !this.nestedError) {
      const message = prefix ? `${prefix}: ${parsed.error.message}` : parsed.error.message;
      this.nestedError = new StepError(message, position + (parsed.error.position || 0));
    }
  }

  addCommand(command) {
    if (!this.seen.has(command)) {
      this.seen.add(command);
      this.collected.push(command);
    }
  }
}

function parseShellWithAst(source, collect = true, shell = 'bash') {
  const lexed = lex(source, shell);
  const parser = new Parser(lexed.tokens, source, collect, shell);
  let ast = { type: 'list', items: [] };
  let parseError = null;
  try {
    ast = parser.parseProgram();
  } catch (error) {
    if (error instanceof StepError) parseError = error;
    else throw error;
  }
  const errors = [lexed.error, parseError, parser.nestedError].filter(Boolean);
  errors.sort((a, b) => (a.position || 0) - (b.position || 0));
  return {
    ast,
    collected: parser.collected,
    error: errors[0] || null,
  };
}

// ---------------------------------------------------------------------------
// Command strings and shell -c analysis

function simpleCommandString(node) {
  if (!node || node.type !== 'simple' || node.words.length === 0) return null;
  return node.words.map((token) => token.raw).join(' ');
}

function staticWord(token) {
  if (!token) return null;
  return token.staticValue;
}

function basename(path) {
  if (!path) return '';
  const cleaned = path.replace(/\/+$/, '');
  const at = cleaned.lastIndexOf('/');
  return at === -1 ? cleaned : cleaned.slice(at + 1);
}

function analyzeShellCommand(node) {
  if (!node || node.type !== 'simple' || node.words.length === 0) return null;
  let index = 0;
  let program = staticWord(node.words[0]);
  if (program === null) return null;
  let base = basename(program);

  if (base === 'env') {
    index = 1;
    while (index < node.words.length) {
      const value = staticWord(node.words[index]);
      if (value === null) return null;
      if (value.startsWith('-')) {
        index++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
        index++;
        continue;
      }
      program = value;
      base = basename(program);
      index++;
      break;
    }
  } else {
    index = 1;
  }

  if (base !== 'bash' && base !== 'sh' && base !== 'dash') return null;
  const shell = base === 'bash' ? 'bash' : 'dash';
  let errexit = false;
  let pipefail = false;

  while (index < node.words.length) {
    const word = node.words[index];
    const value = staticWord(word);
    if (value === null) return { type: 'inner-dynamic', program: base, shell };
    if (value === '--') {
      index++;
      break;
    }
    if (value.startsWith('--')) {
      index++;
      continue;
    }
    if (value === '-' || !value.startsWith('-') || value === '-') break;

    const cluster = value.slice(1);
    let at = 0;
    let sawC = false;
    while (at < cluster.length) {
      const ch = cluster[at];
      if (ch === 'c') {
        sawC = true;
        const commandToken = node.words[index + 1];
        if (!commandToken) {
          return { type: 'inner-missing', program: base, shell };
        }
        const source = staticWord(commandToken);
        return {
          type: 'inner',
          program: base,
          shell,
          source: source ?? '',
          dynamic: source === null,
          errexit,
          pipefail,
        };
      }
      if (ch === 'e') {
        errexit = true;
        at++;
        continue;
      }
      if (ch === 'o' || ch === 'O') {
        let optionName;
        if (at + 1 < cluster.length) {
          optionName = cluster.slice(at + 1);
          at = cluster.length;
        } else {
          const optionToken = node.words[index + 1];
          if (!optionToken) return { type: 'inner-missing', program: base, shell };
          optionName = staticWord(optionToken);
          if (optionName === null) return { type: 'inner-dynamic', program: base, shell };
          index++;
          at = cluster.length;
        }
        if (optionName === 'pipefail') pipefail = true;
        if (optionName === 'errexit') errexit = true;
        continue;
      }
      at++;
    }
    if (sawC) break;
    index++;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Evaluator

let nextEnvId = 1;

function makeEnv(options) {
  return {
    shell: options.shell,
    errexit: options.errexit,
    pipefail: options.pipefail,
    functions: new Map(),
    id: nextEnvId++,
  };
}

function envWith(env, changes) {
  return {
    shell: changes.shell ?? env.shell,
    errexit: changes.errexit ?? env.errexit,
    pipefail: changes.pipefail ?? env.pipefail,
    functions: changes.functions ?? env.functions,
    id: nextEnvId++,
  };
}

function outcome(code, env, flags = {}) {
  return {
    code,
    fatal: Boolean(flags.fatal),
    exempt: Boolean(flags.exempt),
    env,
  };
}

function dedupeOutcomes(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = `${item.code}|${item.fatal ? 1 : 0}|${item.exempt ? 1 : 0}|${item.env.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function applyErrexit(outcomes, ctx) {
  if (ctx.ignoreErrexit) return outcomes;
  return outcomes.map((item) => {
    if (!item.fatal && item.code !== 0 && item.env.errexit && !item.exempt) {
      return { ...item, fatal: true };
    }
    return item;
  });
}

function codeSet(outcomes) {
  return [...new Set(outcomes.map((item) => (item.code === 0 ? PASS : FAIL)))];
}

function evalNode(node, env, ctx, chosen) {
  if (ctx.missing && node.type !== 'list' && nodeHasExpression(node)) {
    ctx.missing.touched = true;
  }
  switch (node.type) {
    case 'list':
      return evalList(node, env, ctx, chosen);
    case 'andor':
      return evalAndOr(node, env, ctx, chosen);
    case 'pipeline':
      return evalPipeline(node, env, ctx, chosen);
    case 'simple':
      return evalSimple(node, env, ctx, chosen);
    case 'conditional':
      return evalConditional(node, env, ctx, chosen);
    case 'background':
      return [{ ...outcome(PASS, env), env }];
    case 'if':
      return evalIf(node, env, ctx, chosen);
    case 'while':
      return evalWhile(node, env, ctx, chosen);
    case 'for':
      return evalFor(node, env, ctx, chosen);
    case 'case':
      return evalCase(node, env, ctx, chosen);
    case 'group':
      return evalNode(node.body, env, ctx, chosen);
    case 'subshell':
      return evalSubshell(node, env, ctx, chosen);
    case 'function':
      return evalFunctionDefinition(node, env, ctx, chosen);
    default:
      return [outcome(PASS, env)];
  }
}

function evalList(node, env, ctx, chosen) {
  let states = [{ code: PASS, fatal: false, exempt: false, env }];
  const ended = [];

  for (const item of node.items) {
    const nextStates = [];
    for (const state of states) {
      const itemCtx = { ...ctx, lastCode: state.code };
      const outcomes = evalNode(item, state.env, itemCtx, chosen);
      for (const itemOutcome of outcomes) {
        if (itemOutcome.fatal) ended.push(itemOutcome);
        else nextStates.push(itemOutcome);
      }
    }
    states = dedupeOutcomes(nextStates);
    if (!states.length) break;
  }

  return dedupeOutcomes([...ended, ...states]);
}

function evalAndOr(node, env, ctx, chosen) {
  const totalOperands = node.rest.length + 1;
  let states = [];
  let terminal = [];

  const firstIsFinal = totalOperands === 1;
  const firstOutcomes = evalNode(
    node.first,
    env,
    { ...ctx, ignoreErrexit: ctx.ignoreErrexit || !firstIsFinal },
    chosen,
  );
  for (const item of firstOutcomes) {
    if (item.fatal) terminal.push(item);
    else states.push({ ...item, computed: item.code === 0 });
  }

  for (let k = 0; k < node.rest.length; k++) {
    const { op, pipeline } = node.rest[k];
    const isFinal = k === node.rest.length - 1;
    const nextStates = [];
    const nextTerminal = terminal;

    for (const state of states) {
      const shouldRun = op === '&&' ? state.code === 0 : state.code !== 0;
      if (!shouldRun) {
        if (op === '&&') {
          nextStates.push({ ...state, exempt: true, computed: true });
        } else {
          nextStates.push(state);
        }
        continue;
      }
      const outcomes = evalNode(
        pipeline,
        state.env,
        { ...ctx, ignoreErrexit: ctx.ignoreErrexit || !isFinal },
        chosen,
      );
      for (const item of outcomes) {
        if (item.fatal) nextTerminal.push(item);
        else nextStates.push({ ...item, computed: true });
      }
    }
    states = dedupeOutcomes(nextStates);
  }

  const results = [...terminal];
  for (const state of states) {
    results.push({
      code: state.code,
      fatal: state.fatal,
      exempt: state.exempt,
      env: state.env,
    });
  }
  return dedupeOutcomes(applyErrexit(results, ctx));
}

function evalPipeline(node, env, ctx, chosen) {
  if (node.commands.length === 1) {
    const only = node.commands[0];
    if (!node.negate) {
      return evalNode(only, env, ctx, chosen);
    }
    const inner = evalNode(only, env, { ...ctx, ignoreErrexit: true }, chosen);
    const negated = [];
    for (const item of inner) {
      if (item.fatal) {
        negated.push(item);
        continue;
      }
      const code = item.code === 0 ? FAIL : PASS;
      negated.push(outcome(code, item.env, { exempt: code === FAIL }));
    }
    return dedupeOutcomes(negated);
  }

  const componentCodes = [];
  for (const command of node.commands) {
    const outcomes = evalNode(command, env, ctx, chosen);
    componentCodes.push(codeSet(outcomes));
  }

  let combos = [{ codes: [] }];
  for (let index = 0; index < componentCodes.length; index++) {
    const next = [];
    for (const combo of combos) {
      for (const code of componentCodes[index]) {
        next.push({ codes: [...combo.codes, code] });
      }
    }
    combos = next;
  }

  const results = [];
  for (const combo of combos) {
    let code;
    if (env.pipefail) {
      code = combo.codes.some((c) => c !== 0) ? FAIL : PASS;
    } else {
      code = combo.codes[combo.codes.length - 1];
    }
    if (node.negate) code = code === 0 ? FAIL : PASS;
    results.push(outcome(code, env, { exempt: node.negate && code === FAIL }));
  }

  const unique = dedupeOutcomes(results);
  if (node.negate) return unique;
  return dedupeOutcomes(applyErrexit(unique, ctx));
}

function evalSimple(node, env, ctx, chosen) {
  const command = simpleCommandString(node);

  if (command === null) {
    return evalAssignment(node, env, ctx, chosen);
  }

  if (command === chosen) {
    const code = ctx.chosenFails === false ? PASS : FAIL;
    return applyErrexit([outcome(code, env)], ctx);
  }

  const first = node.words[0];
  const name = first.staticValue !== null ? basename(first.staticValue) : null;
  const literalName = first.staticValue;

  if (literalName === 'set') {
    return evalSet(node, env, ctx);
  }

  if (name === 'false') {
    return applyErrexit([outcome(FAIL, env)], ctx);
  }
  if (name === 'true' || literalName === ':') {
    return [outcome(PASS, env)];
  }

  if (name === 'exit') {
    return evalExit(node, env, ctx);
  }

  if (name && env.functions.has(name)) {
    return evalFunctionCall(name, node, env, ctx, chosen);
  }

  const inner = analyzeShellCommand(node);
  if (inner) {
    if (inner.type === 'inner-missing') {
      return applyErrexit([outcome(FAIL, env)], ctx);
    }
    if (inner.type === 'inner') {
      if (inner.dynamic) return [outcome(PASS, env)];
      const parsed = parseShellWithAst(inner.source, false, inner.shell);
      if (parsed.error) {
        return applyErrexit([outcome(FAIL, env)], ctx);
      }
      const innerEnv = makeEnv({
        shell: inner.shell,
        errexit: inner.errexit,
        pipefail: inner.pipefail,
      });
      const innerOutcomes = evalNode(parsed.ast, innerEnv, { ignoreErrexit: false, lastCode: PASS, chosenFails: ctx.chosenFails, missing: ctx.missing, dashPipefailSupport: ctx.dashPipefailSupport }, chosen);
      const codes = codeSet(innerOutcomes);
      const results = codes.map((code) => outcome(code, env));
      return dedupeOutcomes(applyErrexit(results, ctx));
    }
    if (inner.type === 'inner-dynamic') {
      return [outcome(PASS, env)];
    }
  }

  if (isConditionalSimple(node, name)) {
    return applyErrexit([outcome(PASS, env), outcome(FAIL, env)], ctx);
  }

  return [outcome(PASS, env)];
}

function isConditionalSimple(node, name) {
  if (name && CONDITIONAL_COMMANDS.has(name)) return true;
  const firstRaw = node.words[0]?.staticValue;
  const first = firstRaw !== null && firstRaw !== undefined ? basename(firstRaw) : null;
  const second = node.words[1]?.staticValue;
  if (first === 'git' && (second === 'grep' || second === 'diff')) return true;
  if (first === 'command' && (second === '-v' || second === '-V')) return true;
  if (first === 'hash' && node.words.length > 1) return true;
  return false;
}

function evalConditional(node, env, ctx, chosen) {
  if (node.command === chosen) {
    const code = ctx.chosenFails === false ? PASS : FAIL;
    return applyErrexit([outcome(code, env)], ctx);
  }
  if (env.shell === 'dash') {
    return applyErrexit([outcome(FAIL, env)], ctx);
  }
  return applyErrexit([outcome(PASS, env), outcome(FAIL, env)], ctx);
}

function evalAssignment(node, env, ctx, chosen) {
  let lastSubSource = null;
  for (const token of node.wordTokens) {
    for (const sub of token.substs) lastSubSource = sub.source;
  }
  let codes = [PASS];
  if (lastSubSource !== null) {
    const parsed = parseShellWithAst(lastSubSource, false, env.shell);
    if (parsed.error) {
      codes = [FAIL];
    } else {
      const innerEnv = envWith(env, { errexit: false });
      const innerOutcomes = evalNode(parsed.ast, innerEnv, { ignoreErrexit: false, lastCode: PASS, chosenFails: ctx.chosenFails, missing: ctx.missing, dashPipefailSupport: ctx.dashPipefailSupport }, chosen);
      codes = codeSet(innerOutcomes);
    }
  }
  const results = codes.map((code) => outcome(code, env));
  return applyErrexit(dedupeOutcomes(results), ctx);
}

function evalExit(node, env, ctx) {
  const arg = node.words[1]?.staticValue;
  let code;
  if (arg === undefined) {
    code = ctx.lastCode === FAIL ? FAIL : PASS;
  } else if (/^\d+$/.test(arg)) {
    code = Number(arg) === 0 ? PASS : FAIL;
  } else {
    code = FAIL;
  }
  return [outcome(code, env, { fatal: true })];
}

function evalSet(node, env, ctx) {
  const args = node.words.slice(1);
  let errexit = env.errexit;
  let pipefail = env.pipefail;
  let failure = false;

  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    const value = token.staticValue;
    if (value === null) continue;
    if (value === '--') break;
    if (value.length < 2 || (value[0] !== '-' && value[0] !== '+')) continue;
    const sign = value[0] === '-' ? true : false;
    const cluster = value.slice(1);
    let at = 0;
    while (at < cluster.length) {
      const ch = cluster[at];
      if (ch === 'e') {
        errexit = sign;
        at++;
        continue;
      }
      if (ch === 'o') {
        let optionName;
        if (at + 1 < cluster.length) {
          optionName = cluster.slice(at + 1);
          at = cluster.length;
        } else {
          const nextToken = args[index + 1];
          optionName = nextToken ? nextToken.staticValue : null;
          index++;
          at = cluster.length;
        }
        if (optionName === 'pipefail') {
          if (env.shell === 'dash' && !ctx.dashPipefailSupport) {
            failure = true;
          } else {
            pipefail = sign;
          }
        } else if (optionName === 'errexit') {
          errexit = sign;
        }
        continue;
      }
      at++;
    }
  }

  const nextEnv = envWith(env, { errexit, pipefail });
  if (failure && env.shell === 'dash') {
    return [outcome(FAIL, env, { fatal: true })];
  }
  return applyErrexit([outcome(failure ? FAIL : PASS, nextEnv)], ctx);
}

function evalIf(node, env, ctx, chosen) {
  const results = [];
  let pending = [{ env, matched: false }];

  for (const clause of node.clauses) {
    const nextPending = [];
    for (const state of pending) {
      const condOutcomes = evalNode(
        clause.cond,
        state.env,
        { ...ctx, ignoreErrexit: true, lastCode: state.lastCode ?? PASS },
        chosen,
      );
      for (const cond of condOutcomes) {
        if (cond.fatal) {
          results.push(cond);
          continue;
        }
        if (cond.code === 0) {
          const bodyOutcomes = evalNode(
            clause.body,
            cond.env,
            { ...ctx, lastCode: PASS },
            chosen,
          );
          results.push(...bodyOutcomes);
        } else {
          nextPending.push({ env: cond.env, matched: false });
        }
      }
    }
    pending = dedupeOutcomes(nextPending.map((state) => ({
      code: PASS,
      fatal: false,
      exempt: false,
      env: state.env,
    }))).map((o) => ({ env: o.env, matched: false }));
    if (!pending.length) break;
  }

  if (pending.length) {
    if (node.elseBody) {
      for (const state of pending) {
        const bodyOutcomes = evalNode(node.elseBody, state.env, { ...ctx, lastCode: PASS }, chosen);
        results.push(...bodyOutcomes);
      }
    } else {
      for (const state of pending) results.push(outcome(PASS, state.env));
    }
  }

  return dedupeOutcomes(applyErrexit(results, ctx));
}

function evalWhile(node, env, ctx, chosen) {
  // Evaluate the condition once. A condition that can be true is handled conservatively
  // if it never settles; the common cases (skipped loop or a failing check) are exact.
  const condOutcomes = evalNode(
    node.cond,
    env,
    { ...ctx, ignoreErrexit: true, lastCode: PASS },
    chosen,
  );
  const results = [];
  for (const cond of condOutcomes) {
    if (cond.fatal) {
      results.push(cond);
      continue;
    }
    const enter = node.until ? cond.code !== 0 : cond.code === 0;
    if (!enter) {
      results.push(outcome(PASS, cond.env));
      continue;
    }
    const bodyOutcomes = evalNode(node.body, cond.env, { ...ctx, lastCode: cond.code }, chosen);
    for (const body of bodyOutcomes) {
      if (body.fatal) results.push(body);
      else results.push(outcome(body.code, body.env, { exempt: body.exempt }));
    }
  }
  if (!results.length) return [outcome(PASS, env)];
  return dedupeOutcomes(applyErrexit(results, ctx));
}

function evalFor(node, env, ctx, chosen) {
  const words = node.words;
  if (words === null) {
    // "for name" without in uses the positional parameters, empty in a script.
    return [outcome(PASS, env)];
  }

  const dynamic = words.some((token) => token.staticValue === null);
  const count = words.length;
  if (count === 0) return [outcome(PASS, env)];

  if (dynamic) {
    const bodyOutcomes = evalNode(node.body, env, { ...ctx, lastCode: PASS }, chosen);
    const results = [outcome(PASS, env), ...bodyOutcomes];
    return dedupeOutcomes(applyErrexit(results, ctx));
  }

  let states = [{ code: PASS, fatal: false, exempt: false, env }];
  const ended = [];
  for (let index = 0; index < count; index++) {
    const nextStates = [];
    for (const state of states) {
      const outcomes = evalNode(node.body, state.env, { ...ctx, lastCode: state.code }, chosen);
      for (const item of outcomes) {
        if (item.fatal) ended.push(item);
        else nextStates.push(item);
      }
    }
    states = dedupeOutcomes(nextStates);
    if (!states.length) break;
  }
  return dedupeOutcomes([...ended, ...states]);
}

function evalCase(node, env, ctx, chosen) {
  const word = node.word.staticValue;
  const allPatternsStatic = node.arms.every((arm) => arm.patterns.every((p) => p.staticValue !== null));

  if (word !== null && allPatternsStatic) {
    const runFrom = (index, force, startEnv) => {
      if (index >= node.arms.length) return [outcome(PASS, startEnv)];
      const arm = node.arms[index];
      const matches = force || arm.patterns.some((pattern) => globMatch(pattern.staticValue, word));
      if (!matches) return runFrom(index + 1, false, startEnv);
      const bodyOutcomes = evalNode(arm.body, startEnv, ctx, chosen);
      const results = [];
      for (const item of bodyOutcomes) {
        if (item.fatal) {
          results.push(item);
        } else if (arm.terminator === ';&') {
          results.push(...runFrom(index + 1, true, item.env));
        } else if (arm.terminator === ';;&') {
          results.push(...runFrom(index + 1, false, item.env));
        } else {
          results.push(item);
        }
      }
      return dedupeOutcomes(results);
    };
    return runFrom(0, false, env);
  }

  const results = [outcome(PASS, env)];
  for (const arm of node.arms) {
    results.push(...evalNode(arm.body, env, ctx, chosen));
  }
  return dedupeOutcomes(results);
}

function globMatch(pattern, text) {
  let regex = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') regex += '.*';
    else if (ch === '?') regex += '.';
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end !== -1) {
        let content = pattern.slice(i + 1, end);
        if (content.startsWith('!')) content = `^${content.slice(1)}`;
        regex += `[${content.replace(/\\/g, '\\\\')}]`;
        i = end;
      } else {
        regex += '\\[';
      }
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  try {
    return new RegExp(regex).test(text);
  } catch {
    return false;
  }
}

function evalSubshell(node, env, ctx, chosen) {
  const bodyOutcomes = evalNode(node.body, env, ctx, chosen);
  const collapsed = [];
  for (const item of bodyOutcomes) {
    const normal = outcome(item.code, env);
    collapsed.push(normal);
  }
  const unique = dedupeOutcomes(collapsed);
  return dedupeOutcomes(applyErrexit(unique, ctx));
}

function evalFunctionDefinition(node, env, ctx, chosen) {
  const functions = new Map(env.functions);
  functions.set(node.name, node.body);
  return [outcome(PASS, envWith(env, { functions }))];
}

function evalFunctionCall(name, node, env, ctx, chosen) {
  const body = env.functions.get(name);
  if (!body) return [outcome(PASS, env)];
  const outcomes = evalNode(body, env, ctx, chosen);
  const results = [];
  for (const item of outcomes) {
    results.push({
      code: item.code,
      fatal: item.fatal,
      exempt: false,
      env: item.env,
    });
  }
  return dedupeOutcomes(applyErrexit(results, ctx));
}

// ---------------------------------------------------------------------------
// Explaining the answer

function findSimpleCommands(node, chosen, out = [], nested = false) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) findSimpleCommands(item, chosen, out, nested);
    return out;
  }
  switch (node.type) {
    case 'simple': {
      const command = simpleCommandString(node);
      if (command === chosen) out.push({ node, nested });
      const inner = analyzeShellCommand(node);
      if (inner && inner.type === 'inner' && !inner.dynamic) {
        const parsed = parseShellWithAst(inner.source, false, inner.shell);
        if (!parsed.error) findSimpleCommands(parsed.ast, chosen, out, true);
      }
      for (const token of node.wordTokens) {
        for (const sub of token.substs) {
          const parsed = parseShellWithAst(sub.source, false);
          if (!parsed.error) findSimpleCommands(parsed.ast, chosen, out, true);
        }
      }
      break;
    }
    case 'conditional':
      if (node.command === chosen) out.push({ node, nested });
      break;
    case 'list':
      findSimpleCommands(node.items, chosen, out, nested);
      break;
    case 'andor':
      findSimpleCommands(node.first, chosen, out, nested);
      for (const item of node.rest) findSimpleCommands(item.pipeline, chosen, out, nested);
      break;
    case 'pipeline':
      findSimpleCommands(node.commands, chosen, out, nested);
      break;
    case 'background':
    case 'group':
      findSimpleCommands(node.command, chosen, out, nested);
      if (node.body) findSimpleCommands(node.body, chosen, out, nested);
      break;
    case 'subshell':
      findSimpleCommands(node.body, chosen, out, nested);
      break;
    case 'if':
      for (const clause of node.clauses) {
        findSimpleCommands(clause.cond, chosen, out, nested);
        findSimpleCommands(clause.body, chosen, out, nested);
      }
      if (node.elseBody) findSimpleCommands(node.elseBody, chosen, out, nested);
      break;
    case 'while':
      findSimpleCommands(node.cond, chosen, out, nested);
      findSimpleCommands(node.body, chosen, out, nested);
      break;
    case 'for':
      findSimpleCommands(node.body, chosen, out, nested);
      break;
    case 'case':
      for (const arm of node.arms) findSimpleCommands(arm.body, chosen, out, nested);
      break;
    case 'function':
      findSimpleCommands(node.body, chosen, out, nested);
      break;
    default:
      break;
  }
  return out;
}

function findPipelines(node, out = [], nested = false) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) findPipelines(item, out, nested);
    return out;
  }
  switch (node.type) {
    case 'pipeline':
      out.push({ node, nested });
      findPipelines(node.commands, out, nested);
      break;
    case 'simple': {
      const inner = analyzeShellCommand(node);
      if (inner && inner.type === 'inner' && !inner.dynamic) {
        const parsed = parseShellWithAst(inner.source, false, inner.shell);
        if (!parsed.error) findPipelines(parsed.ast, out, true);
      }
      for (const token of node.wordTokens) {
        for (const sub of token.substs) {
          const parsed = parseShellWithAst(sub.source, false);
          if (!parsed.error) findPipelines(parsed.ast, out, true);
        }
      }
      break;
    }
    case 'list':
      findPipelines(node.items, out, nested);
      break;
    case 'andor':
      findPipelines(node.first, out, nested);
      for (const item of node.rest) findPipelines(item.pipeline, out, nested);
      break;
    case 'background':
    case 'group':
      findPipelines(node.command, out, nested);
      if (node.body) findPipelines(node.body, out, nested);
      break;
    case 'subshell':
      findPipelines(node.body, out, nested);
      break;
    case 'if':
      for (const clause of node.clauses) {
        findPipelines(clause.cond, out, nested);
        findPipelines(clause.body, out, nested);
      }
      if (node.elseBody) findPipelines(node.elseBody, out, nested);
      break;
    case 'while':
      findPipelines(node.cond, out, nested);
      findPipelines(node.body, out, nested);
      break;
    case 'for':
      findPipelines(node.body, out, nested);
      break;
    case 'case':
      for (const arm of node.arms) findPipelines(arm.body, out, nested);
      break;
    case 'function':
      findPipelines(node.body, out, nested);
      break;
    default:
      break;
  }
  return out;
}

function nodeCommandHints(node) {
  if (!node) return [];
  if (node.type === 'simple') {
    const command = simpleCommandString(node);
    return command ? [command] : [];
  }
  if (node.type === 'conditional') return [node.command];
  if (node.type === 'pipeline') return node.commands.flatMap(nodeCommandHints);
  if (node.type === 'andor') {
    return [node.first, ...node.rest.map((item) => item.pipeline)].flatMap(nodeCommandHints);
  }
  if (node.type === 'list') return node.items.flatMap(nodeCommandHints);
  if (node.type === 'group' || node.type === 'background') return nodeCommandHints(node.body || node.command);
  if (node.type === 'subshell') return nodeCommandHints(node.body);
  if (node.type === 'if') {
    return [
      ...node.clauses.flatMap((clause) => [
        ...nodeCommandHints(clause.cond),
        ...nodeCommandHints(clause.body),
      ]),
      ...(node.elseBody ? nodeCommandHints(node.elseBody) : []),
    ];
  }
  if (node.type === 'while') return [...nodeCommandHints(node.cond), ...nodeCommandHints(node.body)];
  if (node.type === 'for') return nodeCommandHints(node.body);
  if (node.type === 'case') return node.arms.flatMap((arm) => nodeCommandHints(arm.body));
  if (node.type === 'function') return nodeCommandHints(node.body);
  return [];
}

function firstConditionalIn(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const item of node) firstConditionalIn(item, out);
    return out;
  }
  switch (node.type) {
    case 'conditional':
      out.push(node.command);
      break;
    case 'simple': {
      const name = node.words[0]?.staticValue;
      if (isConditionalSimple(node, name)) {
        out.push(simpleCommandString(node));
      }
      const inner = analyzeShellCommand(node);
      if (inner && inner.type === 'inner' && !inner.dynamic) {
        const parsed = parseShellWithAst(inner.source, false, inner.shell);
        if (!parsed.error) firstConditionalIn(parsed.ast, out);
      }
      for (const token of node.wordTokens) {
        for (const sub of token.substs) {
          const parsed = parseShellWithAst(sub.source, false);
          if (!parsed.error) firstConditionalIn(parsed.ast, out);
        }
      }
      break;
    }
    case 'list':
      firstConditionalIn(node.items, out);
      break;
    case 'andor':
      firstConditionalIn(node.first, out);
      for (const item of node.rest) firstConditionalIn(item.pipeline, out);
      break;
    case 'pipeline':
      firstConditionalIn(node.commands, out);
      break;
    case 'background':
    case 'group':
      firstConditionalIn(node.command || node.body, out);
      break;
    case 'subshell':
      firstConditionalIn(node.body, out);
      break;
    case 'if':
      for (const clause of node.clauses) {
        firstConditionalIn(clause.cond, out);
        firstConditionalIn(clause.body, out);
      }
      if (node.elseBody) firstConditionalIn(node.elseBody, out);
      break;
    case 'while':
      firstConditionalIn(node.cond, out);
      firstConditionalIn(node.body, out);
      break;
    case 'for':
      firstConditionalIn(node.body, out);
      break;
    case 'case':
      for (const arm of node.arms) firstConditionalIn(arm.body, out);
      break;
    case 'function':
      firstConditionalIn(node.body, out);
      break;
    default:
      break;
  }
  return out;
}

function quoteForReason(text) {
  return text.replace(/'/g, `'\\''`);
}

function verdictForMode(source, place, command, chosenFails, dashPipefailSupport) {
  const parsed = parseShellWithAst(source, true, place === 'package' ? 'dash' : 'bash');
  if (parsed.error || !parsed.collected.includes(command)) return null;
  const env = makeEnv(BASE_OPTIONS[place]);
  const outcomes = evalNode(parsed.ast, env, {
    ignoreErrexit: false,
    lastCode: PASS,
    chosenFails,
    missing: { touched: false },
    dashPipefailSupport,
  }, command);
  const codes = codeSet(outcomes);
  const canFail = codes.includes(FAIL);
  const canPass = codes.includes(PASS);
  if (canFail && !canPass) return 'can';
  if (canPass && !canFail) return 'cannot';
  return 'unknown';
}

function verdictFor(source, place, command, chosenFails) {
  return verdictForMode(source, place, command, chosenFails, false);
}

function changeWorks(source, place, command) {
  return verdictFor(source, place, command, true) === 'can'
    && verdictFor(source, place, command, false) === 'cannot';
}

function changeWorksBoth(source, place, command) {
  for (const dashPipefailSupport of [false, true]) {
    if (verdictForMode(source, place, command, true, dashPipefailSupport) !== 'can') return false;
    if (verdictForMode(source, place, command, false, dashPipefailSupport) !== 'cannot') return false;
  }
  return true;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function removeOr(source, right) {
  const pattern = new RegExp(`\\s*\\|\\|\\s*${escapeRegExp(right)}\\s*`);
  const next = source.replace(pattern, ' ');
  return next === source ? null : next;
}

function setPipefailInfo(node) {
  if (!node || node.type !== 'simple' || node.words.length === 0) return null;
  if (node.words[0].staticValue !== 'set') return null;
  const args = node.words.slice(1);
  let found = null;

  for (let index = 0; index < args.length; index++) {
    const value = args[index].staticValue;
    if (value === null) continue;
    if (value === '--') break;
    if (value.length < 2 || (value[0] !== '-' && value[0] !== '+')) continue;
    const sign = value[0] === '-';
    const cluster = value.slice(1);
    let at = 0;
    while (at < cluster.length) {
      const ch = cluster[at];
      if (ch === 'o') {
        let optionName;
        if (at + 1 < cluster.length) {
          optionName = cluster.slice(at + 1);
          at = cluster.length;
        } else {
          const next = args[index + 1];
          optionName = next ? next.staticValue : null;
          index++;
          at = cluster.length;
        }
        if (optionName === 'pipefail') {
          found = { sign, command: simpleCommandString(node) };
        }
        continue;
      }
      at++;
    }
  }
  return found;
}

function inspectDashPipefail(ast, chosen, rootShell) {
  const rootScope = { shell: rootShell, events: [], hits: [], children: [] };

  const makeChildScope = (parent, shell) => {
    const child = { shell, events: [], hits: [], children: [] };
    parent.children.push(child);
    return child;
  };

  const walk = (node, scope, ancestors, pipelineInfo) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, scope, ancestors, pipelineInfo);
      return;
    }
    switch (node.type) {
      case 'simple': {
        const position = node.words[0]?.position ?? 0;
        if (scope.shell === 'dash') {
          const info = setPipefailInfo(node);
          if (info) scope.events.push({ ...info, node, position, scope });
        }
        if (simpleCommandString(node) === chosen) {
          scope.hits.push({ node, position, scope, ancestors, pipeline: pipelineInfo });
        }
        const inner = analyzeShellCommand(node);
        if (inner && inner.type === 'inner' && !inner.dynamic) {
          const parsedInner = parseShellWithAst(inner.source, false, inner.shell);
          if (!parsedInner.error) {
            const child = makeChildScope(scope, inner.shell);
            walk(parsedInner.ast, child, [...ancestors, { scope, position }], null);
          }
        }
        for (const token of node.wordTokens) {
          for (const sub of token.substs) {
            const parsedSub = parseShellWithAst(sub.source, false, scope.shell);
            if (!parsedSub.error) {
              const child = makeChildScope(scope, scope.shell);
              walk(parsedSub.ast, child, [...ancestors, { scope, position: token.position ?? position }], null);
            }
          }
        }
        break;
      }
      case 'conditional': {
        const position = node.tokens[0]?.position ?? 0;
        if (node.command === chosen) {
          scope.hits.push({ node, position, scope, ancestors, pipeline: pipelineInfo });
        }
        for (const token of node.tokens || []) {
          for (const sub of token.substs || []) {
            const parsedSub = parseShellWithAst(sub.source, false, scope.shell);
            if (!parsedSub.error) {
              const child = makeChildScope(scope, scope.shell);
              walk(parsedSub.ast, child, [...ancestors, { scope, position }], null);
            }
          }
        }
        break;
      }
      case 'list':
        for (const item of node.items) walk(item, scope, ancestors, pipelineInfo);
        break;
      case 'andor':
        walk(node.first, scope, ancestors, pipelineInfo);
        for (const item of node.rest) walk(item.pipeline, scope, ancestors, pipelineInfo);
        break;
      case 'pipeline': {
        const commands = node.commands;
        const lastHints = nodeCommandHints(commands[commands.length - 1]);
        const lastHint = lastHints[lastHints.length - 1] || 'the last command';
        commands.forEach((command, index) => {
          const info = {
            multi: commands.length > 1,
            index,
            total: commands.length,
            isLast: index === commands.length - 1,
            lastHint,
          };
          walk(command, scope, ancestors, info);
        });
        break;
      }
      case 'background':
        walk(node.command, scope, ancestors, pipelineInfo);
        break;
      case 'group':
      case 'subshell':
        walk(node.body, scope, ancestors, pipelineInfo);
        break;
      case 'if':
        for (const clause of node.clauses) {
          walk(clause.cond, scope, ancestors, pipelineInfo);
          walk(clause.body, scope, ancestors, pipelineInfo);
        }
        if (node.elseBody) walk(node.elseBody, scope, ancestors, pipelineInfo);
        break;
      case 'while':
        walk(node.cond, scope, ancestors, pipelineInfo);
        walk(node.body, scope, ancestors, pipelineInfo);
        break;
      case 'for':
        walk(node.body, scope, ancestors, pipelineInfo);
        break;
      case 'case':
        for (const arm of node.arms) walk(arm.body, scope, ancestors, pipelineInfo);
        break;
      case 'function':
        walk(node.body, scope, ancestors, pipelineInfo);
        break;
      default:
        break;
    }
  };

  walk(ast, rootScope, [], null);
  const events = [];
  const hits = [];
  const collect = (scope) => {
    events.push(...scope.events);
    hits.push(...scope.hits);
    for (const child of scope.children) collect(child);
  };
  collect(rootScope);
  return { events, hits };
}

function removeSourceSpans(source, spans) {
  let out = source;
  const ordered = [...spans].sort((a, b) => b.start - a.start);
  for (const span of ordered) {
    let start = span.start;
    let end = span.end;
    while (end < out.length && (out[end] === ' ' || out[end] === '\t')) end++;
    if (out[end] === ';' || out[end] === '\n') {
      end++;
      while (end < out.length && (out[end] === ' ' || out[end] === '\t')) end++;
    } else if (out[end] === '&' && out[end + 1] === '&') {
      end += 2;
      while (end < out.length && (out[end] === ' ' || out[end] === '\t')) end++;
    } else {
      while (start > 0 && (out[start - 1] === ' ' || out[start - 1] === '\t')) start--;
      if (start > 0 && (out[start - 1] === ';' || out[start - 1] === '\n')) start--;
    }
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

function stripPipefailSetsFromSource(source, shell) {
  const parsed = parseShellWithAst(source, false, shell);
  if (parsed.error) return source;
  const spans = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    switch (node.type) {
      case 'simple': {
        if (shell === 'dash' && setPipefailInfo(node)) {
          const first = node.words[0];
          const last = node.words[node.words.length - 1];
          spans.push({ start: first.position, end: last.position + last.raw.length });
        }
        break;
      }
      case 'list':
        visit(node.items);
        break;
      case 'andor':
        visit(node.first);
        for (const item of node.rest) visit(item.pipeline);
        break;
      case 'pipeline':
        visit(node.commands);
        break;
      case 'background':
        visit(node.command);
        break;
      case 'group':
      case 'subshell':
        visit(node.body);
        break;
      case 'if':
        for (const clause of node.clauses) {
          visit(clause.cond);
          visit(clause.body);
        }
        if (node.elseBody) visit(node.elseBody);
        break;
      case 'while':
        visit(node.cond);
        visit(node.body);
        break;
      case 'for':
        visit(node.body);
        break;
      case 'case':
        for (const arm of node.arms) visit(arm.body);
        break;
      case 'function':
        visit(node.body);
        break;
      default:
        break;
    }
  };
  visit(parsed.ast);
  if (!spans.length) return source;
  return removeSourceSpans(source, spans);
}

function replaceDashShellCommands(source, shell) {
  const parsed = parseShellWithAst(source, false, shell);
  if (parsed.error) return source;
  const replacements = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    switch (node.type) {
      case 'simple': {
        const inner = analyzeShellCommand(node);
        if (inner && inner.type === 'inner' && inner.shell === 'dash' && !inner.dynamic) {
          const nested = replaceDashShellCommands(inner.source, 'dash');
          const stripped = stripPipefailSetsFromSource(nested, 'dash');
          const innerSource = stripped.trim() ? stripped : nested;
          const first = node.words[0];
          const last = node.words[node.words.length - 1];
          replacements.push({
            start: first.position,
            end: last.position + last.raw.length,
            text: `bash -o pipefail -c '${quoteForReason(innerSource)}'`,
          });
        }
        break;
      }
      case 'list':
        visit(node.items);
        break;
      case 'andor':
        visit(node.first);
        for (const item of node.rest) visit(item.pipeline);
        break;
      case 'pipeline':
        visit(node.commands);
        break;
      case 'background':
        visit(node.command);
        break;
      case 'group':
      case 'subshell':
        visit(node.body);
        break;
      case 'if':
        for (const clause of node.clauses) {
          visit(clause.cond);
          visit(clause.body);
        }
        if (node.elseBody) visit(node.elseBody);
        break;
      case 'while':
        visit(node.cond);
        visit(node.body);
        break;
      case 'for':
        visit(node.body);
        break;
      case 'case':
        for (const arm of node.arms) visit(arm.body);
        break;
      case 'function':
        visit(node.body);
        break;
      default:
        break;
    }
  };
  visit(parsed.ast);
  if (!replacements.length) return source;
  let out = source;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return out;
}

function findDashPipefailChange(source, place, chosen) {
  const rootShell = place === 'package' ? 'dash' : 'bash';
  const candidates = [];
  const add = (candidate) => {
    if (candidate && candidate.trim() && !candidates.includes(candidate)) candidates.push(candidate);
  };
  const wrap = (text, flags) => `bash ${flags} -c '${quoteForReason(text)}'`;

  const stripped = stripPipefailSetsFromSource(source, rootShell);
  if (stripped !== source) add(stripped);
  const replaced = replaceDashShellCommands(source, rootShell);
  if (replaced !== source) add(replaced);

  const base = [];
  if (stripped !== source) base.push(stripped);
  base.push(source);
  for (const text of base) {
    add(wrap(text, '-o pipefail'));
    add(wrap(text, '-eo pipefail'));
  }

  if (replaced !== source) {
    add(wrap(replaced, '-o pipefail'));
    add(wrap(replaced, '-eo pipefail'));
    const replacedStripped = stripPipefailSetsFromSource(replaced, rootShell);
    if (replacedStripped !== replaced) {
      add(replacedStripped);
      add(wrap(replacedStripped, '-o pipefail'));
      add(wrap(replacedStripped, '-eo pipefail'));
    }
  }

  for (const candidate of candidates) {
    if (changeWorksBoth(candidate, place, chosen)) return candidate;
  }
  return null;
}

function dashPipefailReason({ verdict, ast, chosen, place, source }) {
  const rootShell = place === 'package' ? 'dash' : 'bash';
  const inspection = inspectDashPipefail(ast, chosen, rootShell);
  if (!inspection.events.length || !inspection.hits.length) return null;

  let selected = null;
  for (const hit of inspection.hits) {
    const chain = [...hit.ancestors, { scope: hit.scope, position: hit.position }];
    const relevant = inspection.events
      .filter((event) => chain.some((entry) => entry.scope === event.scope))
      .map((event) => {
        const entry = chain.find((item) => item.scope === event.scope);
        return { ...event, before: event.position < entry.position };
      });
    if (relevant.length) {
      selected = { hit, relevant };
      break;
    }
  }
  if (!selected) return null;

  const { hit, relevant } = selected;
  const nearestScope = hit.scope;
  const sameScope = relevant.filter((event) => event.scope === nearestScope);
  const sameBefore = sameScope.filter((event) => event.before).sort((a, b) => a.position - b.position);
  const anyBefore = relevant.filter((event) => event.before);

  let primary;
  if (sameBefore.length) primary = sameBefore[sameBefore.length - 1];
  else if (anyBefore.length) primary = anyBefore[anyBefore.length - 1];
  else if (sameScope.length) primary = sameScope[sameScope.length - 1];
  else primary = relevant[0];

  const oldAlwaysFails = verdictForMode(source, place, chosen, false, false) === 'can';
  const oldPart = `Older dash (Ubuntu 24.04, macOS) has no \`pipefail\`: \`${primary.command}\` stops with exit 2${primary.before ? ` before \`${chosen}\` runs` : ''}${oldAlwaysFails ? ', so the step fails even when the check passes' : ''}.`;

  let effective = false;
  if (nearestScope.shell === 'dash' && sameBefore.length) {
    effective = sameBefore[sameBefore.length - 1].sign;
  }
  const newVerdict = verdictForMode(source, place, chosen, true, true);
  const pipeline = hit.pipeline;
  const lastHint = pipeline?.lastHint || 'the last command';
  const inInnerPipe = Boolean(pipeline && pipeline.multi && !pipeline.isLast);
  let newer;

  if (nearestScope.shell === 'dash' && effective) {
    if (inInnerPipe) {
      newer = 'Newer dash (Ubuntu 26.04) has it, so the pipe fails if any part does';
      if (newVerdict !== 'can') newer += ', but the step can still pass';
    } else if (pipeline && pipeline.multi) {
      newer = newVerdict === 'can'
        ? `Newer dash (Ubuntu 26.04) has it, so the pipe still uses \`${lastHint}\`'s result`
        : 'Newer dash (Ubuntu 26.04) has it, but the step can still pass';
    } else {
      newer = newVerdict === 'can'
        ? `Newer dash (Ubuntu 26.04) has it, so \`${chosen}\` failing still fails the step`
        : 'Newer dash (Ubuntu 26.04) has it, but the step can still pass';
    }
  } else if (inInnerPipe) {
    const disabled = sameBefore.length && !sameBefore[sameBefore.length - 1].sign;
    const after = sameScope.some((event) => !event.before);
    if (disabled) {
      newer = `Newer dash (Ubuntu 26.04) has it, but \`${sameBefore[sameBefore.length - 1].command}\` turns it off, so the pipe passes on \`${lastHint}\`'s result`;
    } else if (primary.scope !== nearestScope) {
      newer = `Newer dash (Ubuntu 26.04) has it, but it does not carry into the nested shell, so the pipe passes on \`${lastHint}\`'s result`;
    } else if (after) {
      newer = `Newer dash (Ubuntu 26.04) has it, but \`${primary.command}\` comes after the pipe, so the pipe passes on \`${lastHint}\`'s result`;
    } else {
      newer = `Newer dash (Ubuntu 26.04) has it, but the pipe passes on \`${lastHint}\`'s result`;
    }
  } else if (pipeline && pipeline.multi) {
    newer = `Newer dash (Ubuntu 26.04) has it, but the pipe already uses \`${lastHint}\`'s result`;
  } else if (newVerdict === 'can') {
    newer = `Newer dash (Ubuntu 26.04) has it, so \`${chosen}\` failing still fails the step`;
  } else {
    newer = 'Newer dash (Ubuntu 26.04) has it, but the step can still pass';
  }

  const change = findDashPipefailChange(source, place, chosen);
  if (change) {
    return `${oldPart} ${newer}; \`${change}\` works on both.`;
  }
  return `${oldPart} ${newer}.`;
}

function explain({ verdict, ast, chosen, place, source, options }) {
  const dashReason = dashPipefailReason({ verdict, ast, chosen, place, source });
  if (dashReason) return { verdict, reason: dashReason };

  const simpleHits = findSimpleCommands(ast, chosen);
  const nestedOnly = simpleHits.length > 0 && simpleHits.every((hit) => hit.nested);
  const hints = nodeCommandHints(ast);

  if (verdict === 'can') {
    const pipelines = findPipelines(ast);
    const chosenInPipeline = pipelines.some(({ node }) => node.commands.length > 1
      && node.commands.some((command) => findSimpleCommands(command, chosen).length > 0));
    if (chosenInPipeline && options.pipefail) {
      return { verdict, reason: 'Here a pipe fails if any part does.' };
    }
    return { verdict, reason: `If \`${chosen}\` fails, so does the step.` };
  }

  if (verdict === 'cannot') {
    const pipelines = findPipelines(ast);
    for (const { node: pipeline, nested } of pipelines) {
      const containsChosen = pipeline.commands.some((command) => findSimpleCommands(command, chosen).length > 0);
      if (!containsChosen) continue;
      const lastHintList = nodeCommandHints(pipeline.commands[pipeline.commands.length - 1]);
      const last = lastHintList[lastHintList.length - 1] || 'the last command';
      const chosenIsLast = findSimpleCommands(pipeline.commands[pipeline.commands.length - 1], chosen).length > 0;
      if (chosenIsLast) continue;
      if (place === 'package' && !nested && !options.pipefail) {
        const changed = `bash -o pipefail -c '${quoteForReason(source)}'`;
        if (changeWorks(changed, place, chosen)) {
          return {
            verdict,
            reason: `The pipe passes on \`${last}\`'s result. \`${changed}\` does not.`,
          };
        }
        const changedE = `bash -eo pipefail -c '${quoteForReason(source)}'`;
        if (changeWorks(changedE, place, chosen)) {
          return {
            verdict,
            reason: `The pipe passes on \`${last}\`'s result. \`${changedE}\` does not.`,
          };
        }
        return {
          verdict,
          reason: `The pipe passes on \`${last}\`'s result. Run \`${chosen}\` on its own instead.`,
        };
      }
      if (!options.pipefail) {
        if (nested) {
          return {
            verdict,
            reason: `The inner pipe passes on \`${last}\`'s result, not \`${chosen}\`'s. Use \`bash -o pipefail -c\` there, or run \`${chosen}\` on its own.`,
          };
        }
        const notPart = `not ${chosen === 'npm test' ? "the tests'" : `\`${chosen}\`'s`}.`;
        const withShellBash = place !== 'github-bash' && changeWorks(source, 'github-bash', chosen);
        const withPipefail = changeWorks(`set -o pipefail; ${source}`, place, chosen);
        if (withShellBash && withPipefail) {
          return {
            verdict,
            reason: `The pipe passes on \`${last}\`'s result, ${notPart} With \`shell: bash\` it can; or put \`set -o pipefail\` before it.`,
          };
        }
        if (withShellBash) {
          return {
            verdict,
            reason: `The pipe passes on \`${last}\`'s result, ${notPart} With \`shell: bash\` it can.`,
          };
        }
        if (withPipefail) {
          return {
            verdict,
            reason: `The pipe passes on \`${last}\`'s result, ${notPart} Put \`set -o pipefail\` before it.`,
          };
        }
        return {
          verdict,
          reason: `The pipe passes on \`${last}\`'s result, ${notPart} Run \`${chosen}\` on its own instead.`,
        };
      }
    }

    const orAbsorb = findOrAbsorb(ast, chosen);
    if (orAbsorb) {
      const without = removeOr(source, orAbsorb);
      if (without !== null && changeWorks(without, place, chosen)) {
        return {
          verdict,
          reason: `\`|| ${orAbsorb}\` turns any failure into a pass. Take it off.`,
        };
      }
      return {
        verdict,
        reason: `\`|| ${orAbsorb}\` turns any failure into a pass. Run \`${chosen}\` on its own instead.`,
      };
    }

    const negated = findNegation(ast, chosen);
    if (negated) {
      const stripped = source.replace(/^\s*!\s*/, '');
      if (stripped !== source && changeWorks(stripped, place, chosen)) {
        return { verdict, reason: '`!` turns the failure into a pass. Take it off.' };
      }
      return {
        verdict,
        reason: `\`!\` turns the failure into a pass. Run \`${chosen}\` on its own instead.`,
      };
    }

    const background = findBackground(ast, chosen);
    if (background) {
      if (place === 'package') {
        const amp = source.match(/&>>?/);
        if (amp) {
          const op = amp[0];
          const fixed = op === '&>>'
            ? source.replace(/&>>\s*([^\s;|&]+)/, '>> $1 2>&1')
            : source.replace(/&>\s*([^\s;|&]+)/, '> $1 2>&1');
          const after = op.slice(1);
          if (fixed !== source && changeWorks(fixed, place, chosen)) {
            return {
              verdict,
              reason: `In dash, \`${op}\` is \`&\` then \`${after}\`, so the check runs in the background and the redirection succeeds. Write \`${fixed}\` instead.`,
            };
          }
          return {
            verdict,
            reason: `In dash, \`${op}\` is \`&\` then \`${after}\`, so the check runs in the background and the redirection succeeds. Run \`${chosen}\` on its own instead.`,
          };
        }
      }
      const stripped = source.replace(/&\s*$/, '');
      if (stripped !== source && changeWorks(stripped, place, chosen)) {
        return { verdict, reason: '`&` runs the check in the background, so its failure does not fail the step. Take it off.' };
      }
      return {
        verdict,
        reason: `\`&\` runs the check in the background, so its failure does not fail the step. Run \`${chosen}\` on its own instead.`,
      };
    }

    const ifAbsorb = findIfCondition(ast, chosen);
    if (ifAbsorb) {
      return {
        verdict,
        reason: 'The `if` catches the failure and runs a branch that succeeds. Make the other branch fail (`exit 1`) or run the check on its own.',
      };
    }

    if (place === 'package') {
      const lastHint = hints[hints.length - 1];
      if (lastHint) {
        if (changeWorks(`set -e; ${source}`, place, chosen)) {
          return {
            verdict,
            reason: `The script ends with \`${lastHint}\`, whose success is the step's result. Add \`set -e\` at the top or put the check last.`,
          };
        }
        return {
          verdict,
          reason: `The script ends with \`${lastHint}\`, whose success is the step's result. Run \`${chosen}\` on its own instead.`,
        };
      }
    }

    const lastHint = hints[hints.length - 1];
    if (lastHint && nestedOnly) {
      return {
        verdict,
        reason: `The check's failure does not reach the step's result. Run \`${chosen}\` on its own instead.`,
      };
    }
    if (lastHint) {
      return {
        verdict,
        reason: `The step ends with \`${lastHint}\`, which succeeds after the check's failure is absorbed. Run \`${chosen}\` on its own instead.`,
      };
    }
    return {
      verdict,
      reason: `The check's failure does not fail the step. Run \`${chosen}\` on its own instead.`,
    };
  }

  const cond = firstConditionalIn(ast)[0];
  if (cond) {
    return {
      verdict,
      reason: `Whether \`${cond}\` succeeds is not in the paste, and it decides whether the step fails.`,
    };
  }
  return {
    verdict,
    reason: 'Whether the check decides the step\'s result is not in the paste.',
  };
}

function pipelineAlwaysFails(pipeline) {
  const hints = nodeCommandHints(pipeline);
  if (!hints.length) return false;
  const last = hints[hints.length - 1];
  return /^false(?:\s|$)/.test(last) || /^exit\s+[1-9]\d*$/.test(last);
}

function findOrAbsorb(ast, chosen, out = null) {
  const visit = (node) => {
    if (out !== null || !node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'andor') {
      let leftHasChosen = findSimpleCommands(node.first, chosen).length > 0;
      for (const item of node.rest) {
        if (out !== null) return;
        if (item.op === '||' && leftHasChosen && !pipelineAlwaysFails(item.pipeline)) {
          const rightHints = nodeCommandHints(item.pipeline);
          if (rightHints.length === 1) {
            out = rightHints[0];
            return;
          }
        }
        const rightHasChosen = findSimpleCommands(item.pipeline, chosen).length > 0;
        leftHasChosen = leftHasChosen || rightHasChosen;
        visit(item.pipeline);
      }
      visit(node.first);
      return;
    }
    for (const key of ['list', 'andor', 'pipeline']) {
      if (node.type === key) {
        if (key === 'list') visit(node.items);
        else if (key === 'andor') visit([node.first, ...node.rest.map((i) => i.pipeline)]);
        else visit(node.commands);
        return;
      }
    }
    if (node.type === 'if') {
      node.clauses.forEach((clause) => { visit(clause.cond); visit(clause.body); });
      if (node.elseBody) visit(node.elseBody);
    } else if (node.type === 'group' || node.type === 'subshell') {
      visit(node.body);
    } else if (node.type === 'background') {
      visit(node.command);
    }
  };
  visit(ast);
  return out;
}

function findNegation(ast, chosen, found = false) {
  const visit = (node) => {
    if (found || !node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'pipeline') {
      if (node.negate && node.commands.some((cmd) => findSimpleCommands(cmd, chosen).length > 0)) {
        found = true;
        return;
      }
      node.commands.forEach(visit);
      return;
    }
    if (node.type === 'list') { node.items.forEach(visit); return; }
    if (node.type === 'andor') { visit(node.first); node.rest.forEach((item) => visit(item.pipeline)); return; }
    if (node.type === 'group' || node.type === 'subshell') { visit(node.body); return; }
    if (node.type === 'background') { visit(node.command); return; }
    if (node.type === 'if') {
      node.clauses.forEach((clause) => { visit(clause.cond); visit(clause.body); });
      if (node.elseBody) visit(node.elseBody);
    }
  };
  visit(ast);
  return found;
}

function findBackground(ast, chosen, found = false) {
  const visit = (node) => {
    if (found || !node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'background'
      && findSimpleCommands(node.command, chosen).length > 0) {
      found = true;
      return;
    }
    if (node.type === 'list') { node.items.forEach(visit); return; }
    if (node.type === 'andor') { visit(node.first); node.rest.forEach((item) => visit(item.pipeline)); return; }
    if (node.type === 'pipeline') { node.commands.forEach(visit); return; }
    if (node.type === 'group' || node.type === 'subshell') { visit(node.body); return; }
    if (node.type === 'background') { visit(node.command); return; }
    if (node.type === 'if') {
      node.clauses.forEach((clause) => { visit(clause.cond); visit(clause.body); });
      if (node.elseBody) visit(node.elseBody);
    }
  };
  visit(ast);
  return found;
}

function findIfCondition(ast, chosen, found = false) {
  const visit = (node) => {
    if (found || !node) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'if') {
      for (const clause of node.clauses) {
        if (findSimpleCommands(clause.cond, chosen).length > 0) {
          found = true;
          return;
        }
        visit(clause.body);
      }
      if (node.elseBody) visit(node.elseBody);
      return;
    }
    if (node.type === 'list') { node.items.forEach(visit); return; }
    if (node.type === 'andor') { visit(node.first); node.rest.forEach((item) => visit(item.pipeline)); return; }
    if (node.type === 'pipeline') { node.commands.forEach(visit); return; }
    if (node.type === 'group' || node.type === 'subshell') { visit(node.body); return; }
    if (node.type === 'background') { visit(node.command); return; }
  };
  visit(ast);
  return found;
}

// ---------------------------------------------------------------------------
// Public API

export function commands(step) {
  const unwrapped = unwrapStep(step);
  const parsed = parseShellWithAst(unwrapped.source, true);
  return parsed.collected;
}

export function parseProblem(step) {
  const unwrapped = unwrapStep(step);
  const parsed = parseShellWithAst(unwrapped.source, true);
  return parsed.error ? parsed.error.message : null;
}

export function judge(step, place, command) {
  if (!Object.prototype.hasOwnProperty.call(BASE_OPTIONS, place)) {
    throw new Error(`Unknown place: ${place}`);
  }
  const unwrapped = unwrapStep(step);
  const shell = place === 'package' ? 'dash' : 'bash';
  const parsed = parseShellWithAst(unwrapped.source, true, shell);

  if (parsed.error) {
    return {
      verdict: 'unknown',
      reason: `The shell can't parse the step: ${parsed.error.message}.`,
    };
  }

  if (typeof command !== 'string' || !parsed.collected.includes(command)) {
    throw new Error(`Command is not in the step: ${String(command)}`);
  }

  const options = BASE_OPTIONS[place];
  const env = makeEnv(options);
  const missing = { touched: false };
  const outcomes = evalNode(parsed.ast, env, {
    ignoreErrexit: false,
    lastCode: PASS,
    chosenFails: true,
    missing,
  }, command);
  const expression = firstWorkflowExpression(unwrapped.source);
  if (expression && missing.touched) {
    return {
      verdict: 'unknown',
      reason: `The \`${expression}\` part is filled in by the workflow, and its text is not in the paste, so it can change whether the step fails.`,
    };
  }
  const codes = codeSet(outcomes);
  const canFail = codes.includes(FAIL);
  const canPass = codes.includes(PASS);
  let verdict = 'unknown';
  if (canFail && !canPass) verdict = 'can';
  else if (canPass && !canFail) verdict = 'cannot';

  return explain({
    verdict,
    ast: parsed.ast,
    chosen: command,
    place,
    source: unwrapped.source,
    options,
  });
}

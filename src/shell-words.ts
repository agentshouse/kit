export interface Cut {
  value: number;
  raw: number;
  quote: string;
}

export interface Word {
  start: number;
  end: number;
  value: string;
  whole: boolean;
  globbed: boolean;
  folder: Cut | null;
  spaced: boolean;
  role: 'command' | 'operand' | 'target';
  of: string | null;
  after: Word | 'start' | 'unknown';
}

export interface Commands {
  words: Word[];
  complete: boolean;
  plain: Word[][] | null;
}

interface Heredoc {
  delimiter: string;
  tabs: boolean;
}

type Read = Omit<Word, 'role' | 'of' | 'after'>;
type Expected = 'target' | 'heredoc' | 'tabbed heredoc' | 'text' | null;

const REDIRECTS: Record<string, Expected> = { '<<<': 'text', '<<-': 'tabbed heredoc', '&>>': 'target', '<<': 'heredoc', '>>': 'target', '<&': 'target', '>&': 'target', '<>': 'target', '>|': 'target', '&>': 'target', '<': 'target', '>': 'target' };
const OPERATORS = [...Object.keys(REDIRECTS), ';;&', '&&', '||', ';;', ';&', '|&', ';', '&', '|', '(', ')'].sort((left, right) => right.length - left.length);
const JOINS = new Set(['&&', '||', ';', '|']);
const ENDS_WORD = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);
const BEFORE_COMMAND = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', '{']);
const CHANGES_FOLDER = new Set(['cd', 'pushd', 'popd']);
const PIPES = new Set(['|', '|&']);
const ENDS_LIST = new Set([';', '\n', ';;', ';&', ';;&']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;
const DESCRIPTOR = /^(?:\d+|-)$/;
const NOWHERE = '/dev/null';

export function commandsOf(source: string, home: string): Commands {
  const words: Word[] = [];
  const heredocs: Heredoc[] = [];
  const plain: Word[][] = [[]];
  let simple = true;
  let complete = true;
  let at = 0;
  let after: Word['after'] = 'start';

  const skipped = (closer: string, escapes: boolean): void => {
    while (at < source.length && source[at] !== closer) at += escapes && source[at] === '\\' ? 2 : 1;
    if (at >= source.length) complete = false;
    at++;
  };

  const bodies = (): void => {
    for (const { delimiter, tabs } of heredocs.splice(0)) {
      for (;;) {
        if (at >= source.length) {
          complete = false;
          return;
        }
        const end = source.indexOf('\n', at);
        const line = source.slice(at, end === -1 ? source.length : end);
        at = end === -1 ? source.length : end + 1;
        if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
      }
    }
  };

  const word = (): Read => {
    const start = at;
    let value = '';
    let whole = true;
    let globbed = false;
    let opaque = false;
    let folder: Cut | null = null;
    let spaced = false;
    const add = (text: string, quote: string): void => {
      if (/\s/.test(text)) spaced = true;
      if (!whole) return;
      value += text;
      if (!text.endsWith('/')) return;
      folder = { value: value.length, raw: at, quote };
      spaced = false;
    };
    const varies = (): void => {
      whole = false;
      opaque = true;
    };
    const expansion = (quote: string): void => {
      const rest = source.slice(at + 1);
      const named = NAME.exec(rest)?.[0];
      if (rest.startsWith('((')) {
        varies();
        at += 3;
        for (let depth = 2; depth > 0 && at < source.length; at++) depth += source[at] === '(' ? 1 : source[at] === ')' ? -1 : 0;
      } else if (rest.startsWith('(')) {
        varies();
        at += 2;
        commands(')');
      } else if (rest.startsWith('{HOME}') && whole && value === '') {
        at += '${HOME}'.length;
        add(home, quote);
      } else if (rest.startsWith('{')) {
        varies();
        at += 2;
        for (let depth = 1; depth > 0; at++) {
          if (at >= source.length) {
            complete = false;
            break;
          }
          if (source[at] === '\\') at++;
          else depth += source[at] === '{' ? 1 : source[at] === '}' ? -1 : 0;
        }
      } else if (named === 'HOME' && whole && value === '') {
        at += '$HOME'.length;
        add(home, quote);
      } else if (named !== undefined) {
        varies();
        at += 1 + named.length;
      } else if (quote === '' && rest.startsWith("'")) {
        varies();
        at += 2;
        skipped("'", true);
      } else if (/^[0-9@*#?$!-]/.test(rest)) {
        varies();
        at += 2;
      } else {
        at++;
        add('$', quote);
      }
    };
    while (at < source.length) {
      const character = source[at]!;
      if ((character === '<' || character === '>') && source[at + 1] === '(') {
        varies();
        at += 2;
        commands(')');
      } else if (ENDS_WORD.has(character)) {
        break;
      } else if (character === "'") {
        at++;
        for (;;) {
          if (at >= source.length) {
            complete = false;
            break;
          }
          const held = source[at++]!;
          if (held === "'") break;
          add(held, "'");
        }
      } else if (character === '"') {
        at++;
        for (;;) {
          if (at >= source.length) {
            complete = false;
            break;
          }
          const held = source[at]!;
          if (held === '"') {
            at++;
            break;
          }
          if (held === '$') expansion('"');
          else if (held === '`') {
            varies();
            at++;
            skipped('`', true);
          } else if (held === '\\' && '$`"\\\n'.includes(source[at + 1] ?? '')) {
            at += 2;
            if (source[at - 1] !== '\n') add(source[at - 1]!, '"');
          } else {
            at++;
            add(held, '"');
          }
        }
      } else if (character === '\\') {
        at += 2;
        if (at > source.length) complete = false;
        else if (source[at - 1] !== '\n') add(source[at - 1]!, '');
      } else if (character === '$') {
        expansion('');
      } else if (character === '`') {
        varies();
        at++;
        skipped('`', true);
      } else if ('*?['.includes(character)) {
        whole = false;
        globbed = true;
        at++;
      } else if (character === '{' && !/^[ \t\n]?$/.test(source[at + 1] ?? '')) {
        varies();
        at++;
      } else if (character === '~' && at === start) {
        at++;
        const next = source[at];
        if (next === undefined || next === '/' || ENDS_WORD.has(next)) add(home, '');
        else varies();
      } else {
        at++;
        add(character, '');
      }
    }
    if (opaque) simple = false;
    return { start, end: at, value, whole, globbed: globbed && !opaque, folder, spaced };
  };

  const commands = (closer: string | null): void => {
    const outer = after;
    let starting = true;
    let expected: Expected = null;
    let name: string | null = null;
    let operands: Word[] = [];
    let joined = '\n';
    let compound: number | null = null;
    let listed = after;
    let settles: Word['after'] | null = null;
    let otherwise = false;
    if (closer !== null) simple = false;
    const changed = (operator: string): void => {
      const [to, ...more] = operands;
      const into = name === 'cd' && to !== undefined && more.length === 0 && to.whole && !to.value.startsWith('-') ? to : 'unknown';
      if (compound !== null) {
        for (const held of words.slice(compound)) held.after = 'unknown';
        after = settles = 'unknown';
      } else if (PIPES.has(joined) || PIPES.has(operator)) {
        return;
      } else if (otherwise) {
        settles = 'unknown';
      } else {
        if (joined === '&&') settles = 'unknown';
        after = into;
      }
    };
    const ended = (operator: string): void => {
      if (name !== null && CHANGES_FOLDER.has(name)) changed(operator);
      if (operator === '||') {
        settles ??= after;
        after = 'unknown';
        otherwise = true;
      } else if (operator === '&' || ENDS_LIST.has(operator)) {
        listed = after = operator === '&' && compound === null ? listed : (settles ?? after);
        settles = null;
        otherwise = false;
      }
      [starting, name, operands, joined] = [true, null, [], operator];
    };
    for (;;) {
      const character = source[at];
      if (character === undefined) {
        if (closer !== null || heredocs.length > 0) complete = false;
        ended('\n');
        after = outer;
        return;
      }
      if (character === ' ' || character === '\t') {
        at++;
        continue;
      }
      if (character === '\\' && source[at + 1] === '\n') {
        at += 2;
        if (at >= source.length) complete = false;
        continue;
      }
      if (character === '\n') {
        at++;
        bodies();
        if (!starting || joined === '&' || ENDS_LIST.has(joined)) ended('\n');
        if (closer === null) plain.push([]);
        continue;
      }
      if (character === '#') {
        while (at < source.length && source[at] !== '\n') at++;
        continue;
      }
      if (character === closer) {
        at++;
        ended('\n');
        after = outer;
        return;
      }
      const substitutes = (character === '<' || character === '>') && source[at + 1] === '(';
      const operator = substitutes ? undefined : OPERATORS.find((one) => source.startsWith(one, at));
      if (operator !== undefined && operator in REDIRECTS) {
        at += operator.length;
        expected = REDIRECTS[operator]!;
        continue;
      }
      if (operator === '(') {
        at++;
        commands(')');
        if (name !== null) {
          [starting, name, operands] = [true, null, []];
          compound ??= words.length;
        }
        continue;
      }
      if (operator !== undefined) {
        at += operator.length;
        ended(operator);
        if (!JOINS.has(operator)) simple = false;
        else if (closer === null) plain.push([]);
        continue;
      }
      const from = after;
      const read = word();
      const redirects = source[at] === '<' || source[at] === '>';
      if (expected === 'heredoc' || expected === 'tabbed heredoc') {
        heredocs.push({ delimiter: read.value, tabs: expected === 'tabbed heredoc' });
        simple = false;
      } else if (expected === 'text') {
        simple = false;
      } else if (expected === 'target') {
        if (!(read.whole && DESCRIPTOR.test(read.value))) {
          words.push({ ...read, role: 'target', of: name, after: from });
          if (read.value !== NOWHERE || !read.whole) simple = false;
        }
      } else if (redirects && read.whole && /^\d+$/.test(source.slice(read.start, read.end))) {
        continue;
      } else if (starting && ASSIGNMENT.test(source.slice(read.start, read.end))) {
        simple = false;
      } else if (starting && read.whole && BEFORE_COMMAND.has(read.value)) {
        simple = false;
        compound ??= words.length;
      } else {
        const held: Word = { ...read, role: starting ? 'command' : 'operand', of: name, after: from };
        if (starting) {
          name = read.whole ? read.value : '';
          if (name === 'case') compound ??= words.length;
        } else {
          operands.push(held);
        }
        words.push(held);
        if (closer === null) plain.at(-1)!.push(held);
        starting = false;
      }
      expected = null;
    }
  };

  commands(null);
  return { words, complete, plain: complete && simple ? plain.filter((command) => command.length > 0) : null };
}

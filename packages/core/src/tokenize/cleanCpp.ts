import type { Token } from '../types.js';

/** Keywords that can make up a variable's type on their own or in a run (`unsigned long long`). */
const TYPE_KEYWORDS: ReadonlySet<string> = new Set([
  'auto', 'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'double', 'float', 'int', 'long', 'short', 'signed',
  'unsigned', 'wchar_t',
]);

const LITERAL_KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'nullptr']);

const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

function isLiteral(token: Token | undefined): boolean {
  if (!token) return false;
  return (
    token.type === 'Number' || token.type === 'String' || token.type === 'Char' || LITERAL_KEYWORDS.has(token.norm)
  );
}

/**
 * If an initialised literal declaration (`<type keywords> name = <literal>;`)
 * starts at `i`, returns the index of its name and of the token after it.
 */
function matchLiteralDeclaration(tokens: readonly Token[], i: number): { name: number; end: number } | undefined {
  let at = i;
  while (tokens[at]?.type === 'Keyword' && TYPE_KEYWORDS.has(tokens[at]!.norm)) at++;
  if (at === i) return undefined;
  const name = at;
  if (tokens[name]?.type !== 'Identifier' || tokens[name + 1]?.norm !== '=') return undefined;
  at = name + 2;
  if (tokens[at]?.norm === '-' || tokens[at]?.norm === '+') at++;
  if (!isLiteral(tokens[at]) || tokens[at + 1]?.norm !== ';') return undefined;
  return { name, end: at + 2 };
}

/**
 * Drops C++ tokens that have no effect and cost a cheater nothing to add,
 * since each one would break the k-grams around it:
 *
 *  - empty statements: a `;` right after `;`, `{` or `}`. A `;` directly
 *    inside parentheses is a for-header and stays; so does the one in
 *    `while (x);`, which is a loop body.
 *  - unused literal variables: `int name = 0;` where `name` occurs nowhere
 *    else in the file.
 *
 * The remaining tokens are returned unchanged, so their byte offsets still
 * point into the original source.
 */
export function cleanCppTokens(tokens: readonly Token[], source: string): Token[] {
  const bytes = new TextEncoder().encode(source);
  // Identifiers are ASCII (see scanner.ts's isIdentPart), so bytes map 1:1 to characters.
  const nameOf = (t: Token): string => String.fromCharCode(...bytes.subarray(t.startByte, t.endByte));

  const uses = new Map<string, number>();
  for (const t of tokens) {
    if (t.type !== 'Identifier') continue;
    const name = nameOf(t);
    uses.set(name, (uses.get(name) ?? 0) + 1);
  }

  const kept: Token[] = [];
  const openers: string[] = [];
  let directiveLine = 0;

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    const previous = kept.at(-1)?.norm;
    const inParentheses = openers.at(-1) === '(';
    const afterStatement = previous === ';' || previous === '{' || previous === '}';

    if (token.norm === ';' && afterStatement && !inParentheses) {
      i++;
      continue;
    }

    // Only at a statement start, so `const int x = 0;` can't lose its tail.
    // A line following a preprocessor directive also starts a statement.
    const afterDirective = kept.at(-1)?.line === directiveLine && token.line > directiveLine;
    if ((previous === undefined || afterStatement || afterDirective) && !inParentheses) {
      const declaration = matchLiteralDeclaration(tokens, i);
      if (declaration && uses.get(nameOf(tokens[declaration.name]!)) === 1) {
        i = declaration.end;
        continue;
      }
    }

    if (token.type === 'Preproc') directiveLine = token.line;
    if (token.type === 'Punct') {
      if (token.norm in CLOSER) openers.push(token.norm);
      else if (openers.length > 0 && token.norm === CLOSER[openers.at(-1)!]) openers.pop();
    }
    kept.push(token);
    i++;
  }

  return kept;
}

export interface SqlQuery {
  text: string;
  tables: string[];
}

/**
 * SQL & data-flow extractor, one regex path.
 *
 * It was dual-path until 0.4.0: a sql-parser-cst CST walk covered whatever the regexes
 * missed. Measured on an 18-statement corpus, the formal path added exactly five real
 * statements — quoted identifiers (CREATE/INSERT/DELETE) and `UPDATE ONLY` — all of which
 * the regex path now covers (QUOTED_TABLE_PATTERNS). It added nothing else, so the walk and
 * the dependency were removed. Re-run `tmp/review/measure-sql.ts` before trusting that.
 */

const TABLE_PATTERNS = [
  /\bFROM\s+([\w.]+)/gi,
  /\bJOIN\s+([\w.]+)/gi,
  /\bINTO\s+([\w.]+)/gi,
  /\bUPDATE\s+([\w.]+)/gi,
  /\bTABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([\w.]+)/gi,
];

/** Quoted identifiers and statement forms the bare \w patterns above miss.
 *  Measured: 5 of 18 real statements (quoted CREATE/INSERT/DELETE, UPDATE ONLY) were only
 *  visible to the formal CST path before these were added. */
const QUOTED_TABLE_PATTERNS = [
  /\bFROM\s+"([^"]+)"/gi,
  /\bJOIN\s+"([^"]+)"/gi,
  /\bINTO\s+"([^"]+)"/gi,
  /\bUPDATE\s+"([^"]+)"/gi,
  /\bTABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"([^"]+)"/gi,
  /\bUPDATE\s+ONLY\s+"?([\w.]+)"?/gi,
];

const ORM_PATTERNS = [
  /@Table\s*\(\s*name\s*=\s*["']([\w.]+)["']\s*\)/gi,
  /@Entity\s*\(\s*name\s*=\s*["']([\w.]+)["']\s*\)/gi,
  /db\.collection\s*\(\s*["']([\w.]+)["']\s*\)/gi,
  /db\.getCollection\s*\(\s*["']([\w.]+)["']\s*\)/gi,
];

/** Config-mapping patterns: Hibernate-style XML and YAML entity mappings.
 *  Kept out of TABLE_PATTERNS so plain SQL/code isn't accidentally scanned
 *  for `table="..."` — callers run `extractConfigMappings` only on config files. */
const XML_TABLE_PATTERN = /\btable\s*=\s*["']([\w.]+)["']/g;
const YAML_TABLE_PATTERN = /^[ \t]*table:[ \t]*([\w.-]+)/gm;

/** Remove comments (block /* *\/, line //, --, #) so SQL keyword regexes
 *  don't match table names inside commented-out code. String literals are
 *  intentionally NOT stripped — too risky for correctness. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ');
}

function collectMatches(text: string, patterns: RegExp[]): Set<string> {
  const out = new Set<string>();
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[1]) out.add(match[1]);
    }
  }
  return out;
}

/** Words that are SQL syntax or prose artefacts, not table names. */
const TABLE_NAME_STOPWORDS = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'FROM', 'JOIN',
  'INTO', 'VALUES', 'SET', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'UNION',
  'ALL', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR', 'NOT',
  'NULL', 'IS', 'IN', 'LIKE', 'EXISTS', 'HAVING', 'ON', 'AS', 'BY', 'FOR', 'WITH',
  'OF', 'HEAD', 'TABLE',
]);

/**
 * A table name must be a dotted identifier, at least two characters, and not a
 * SQL keyword: the regex path otherwise records aliases (`a`), prose words
 * (`of`) and filenames (`history.ts`) as tables.
 */
export function isPlausibleTableName(name: string): boolean {
  const parts = name.trim().split('.');
  if (parts.length === 0 || parts.length > 2) return false;
  return parts.every(
    (part) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(part) &&
      part.length >= 2 &&
      !TABLE_NAME_STOPWORDS.has(part.toUpperCase())
  );
}

/** Extract referenced table/collection names from a block of source text
 *  (SQL, ORM annotations, or MongoDB calls) via the regex path. */
export function extractTables(text: string): string[] {
  const stripped = stripComments(text);
  return Array.from(
    new Set([
      ...collectMatches(stripped, TABLE_PATTERNS),
      ...collectMatches(stripped, QUOTED_TABLE_PATTERNS),
      ...collectMatches(stripped, ORM_PATTERNS),
    ]),
  ).filter(isPlausibleTableName);
}

/** Split a CREATE TABLE column-definition list on top-level commas, respecting
 *  nested parentheses (Case 1: `id INT, meta JSON(10,2), PRIMARY KEY (id)`).
 *  Accepts the inner list text or a string wrapped in an outer paren group. */
export function splitColumnDefinitions(text: string): string[] {
  let s = text.trim();
  // Strip one outer paren wrapper if present.
  if (s.startsWith('(') && s.endsWith(')')) {
    // Only strip if the outer parens are balanced as a single group.
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0 && i !== s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (wrapsAll) s = s.slice(1, -1);
  }
  if (s.trim() === '') return [];

  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let inStr: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      const seg = s.slice(start, i).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
  }
  const last = s.slice(start).trim();
  if (last) out.push(last);
  return out;
}

/** Recursively collect identifier names that represent table references. */
/** Extract table names from XML/YAML config mappings (Hibernate, JPA, YAML
 *  entity definitions). Callers should only run this on .xml/.yaml/.yml files
 *  so plain SQL/code isn't scanned for `table="..."`. */
export function extractConfigMappings(text: string): string[] {
  const out = new Set<string>();
  XML_TABLE_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = XML_TABLE_PATTERN.exec(text)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  YAML_TABLE_PATTERN.lastIndex = 0;
  while ((m = YAML_TABLE_PATTERN.exec(text)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  return Array.from(out);
}

/** Coordinator: whole-text extraction. Runs the regex path always, and the
 *  formal path when the text looks like SQL, merging both. Returns one
 *  SqlQuery covering the whole block with all referenced tables merged —
 *  callers insert one row per file. */
export function extractSql(text: string): { queries: SqlQuery[] } {
  const regexTables = new Set(extractTables(text));
  return {
    queries: [{ text, tables: Array.from(regexTables).filter(isPlausibleTableName) }],
  };
}
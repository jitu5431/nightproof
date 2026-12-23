/** Names are public. The values they replace are never written to an exported file. */
export const HOME_RULE = 'home-directory → ~';
export const SESSION_RULE = 'tirion-session → pseudonym';
export const RULES = {
  [HOME_RULE]: 'The absolute path of the local home folder is shown as ~.',
  [SESSION_RULE]:
    'Each local Tirion session identifier is shown as session-001, session-002 and so on.',
};

/** Kept on the machine that made the evidence, so that every change can be undone and checked. */
export interface PrivateMapping {
  /** Pseudonym to real identifier. */
  sessions: Record<string, string>;
  /**
   * Per exported file whose original already had a `~`: what each `~` stood for, in order.
   * `h` is the home folder, `e` its JSON-escaped form and `o` an original `~`.
   */
  tildes: Record<string, string>;
}

// Without word boundaries: inside nested JSON, an escaped line break may come directly before.
const SESSION = /sess_[0-9a-zA-Z]+/g;
const PSEUDONYM = /session-\d{3,}/g;

export function sessionsIn(text: string): string[] {
  return text.match(SESSION) ?? [];
}
export function pseudonym(index: number): string {
  return `session-${String(index + 1).padStart(3, '0')}`;
}

export interface Cleaned {
  text: string;
  rules: Record<string, number>;
  tildes: string;
}

/** Exact substitutions only. Anything that could not be undone is refused. */
export function cleanText(
  original: string,
  home: string,
  /** Real identifier to pseudonym. */
  sessions: ReadonlyMap<string, string>,
): Cleaned {
  const escaped = home.replaceAll('/', '\\/');
  let tildes = '';
  let text = '';
  for (let at = 0; at < original.length;) {
    const token = original.startsWith(home, at)
      ? home
      : escaped !== home && original.startsWith(escaped, at)
        ? escaped
        : null;
    if (token === null) {
      const next = nextIndex(original, at + 1, [home, escaped, '~']);
      if (original[at] === '~') tildes += 'o';
      text += original.slice(at, next);
      at = next;
      continue;
    }
    if (/^[\w-]/.test(original.slice(at + token.length, at + token.length + 1)))
      throw new Error('A path only begins like the home folder; refusing to change it');
    tildes += token === home ? 'h' : 'e';
    text += '~';
    at += token.length;
  }
  const rules: Record<string, number> = {};
  const homes = tildes.replaceAll('o', '').length;
  if (homes > 0) rules[HOME_RULE] = homes;
  const found = sessionsIn(text);
  if (found.length > 0) {
    if (text.match(PSEUDONYM) !== null)
      throw new Error('A pseudonym already exists in the original');
    text = text.replace(SESSION, (id) => {
      const name = sessions.get(id);
      if (name === undefined) throw new Error('An unknown session identifier was found');
      return name;
    });
    rules[SESSION_RULE] = found.length;
  }
  return { text, rules, tildes };
}

function nextIndex(text: string, from: number, tokens: readonly string[]): number {
  const found = tokens.map((token) => text.indexOf(token, from)).filter((index) => index >= 0);
  return found.length === 0 ? text.length : Math.min(...found);
}

/** Rebuild the original text from an exported file. */
export function restoreText(
  exported: string,
  rules: Readonly<Record<string, number>>,
  home: string,
  mapping: PrivateMapping,
  path: string,
): string {
  let text = exported;
  if (rules[SESSION_RULE] !== undefined)
    text = text.replace(PSEUDONYM, (name) => mapping.sessions[name] ?? name);
  if (rules[HOME_RULE] === undefined) return text;
  const kinds = mapping.tildes[path];
  let index = 0;
  return text.replaceAll('~', () => {
    const kind = kinds === undefined ? 'h' : kinds[index++];
    if (kind === 'o') return '~';
    return kind === 'e' ? home.replaceAll('/', '\\/') : home;
  });
}

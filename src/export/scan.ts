import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listFiles } from './select.js';

/** Read from this machine when the scan runs. Never written to code, output or evidence. */
export interface LocalValues {
  home?: string | undefined;
  username?: string | undefined;
  emails?: readonly string[];
}

const PATTERNS: Record<string, RegExp> = {
  'anthropic-key': /sk-ant-[\w-]*/g,
  'api-key': /\bsk-[A-Za-z0-9_-]{16,}/g,
  'github-token': /\bgh[opsur]_[A-Za-z0-9]{16,}|\bgithub_pat_\w+/g,
  'sonar-token': /SONAR_TOKEN|\bsq[apu]_[0-9a-f]{20,}/g,
  'bearer-token': /\bbearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  'aws-key': /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY/g,
  'json-web-token': /\beyJ[\w-]{10,}\.[\w-]{10,}/g,
  'assigned-credential':
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\\?["']?\s*[:=]\s*\\?["'][^"'\\\s]{6,}/gi,
  'account-identifier': /"\w*(?:account|user|tenant|org|organi[sz]ation)_?(?:id|uuid)\w*\\?"\s*:/gi,
  'home-folder': /\/(?:Users|home)\/[a-z][\w.-]*/g,
  'tirion-session': /sess_[0-9a-f]{8,}/g,
  email: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
};

/** Reviewed matches that are not private. Each needs a rule, a place, a text and a reason. */
export const ALLOWED: readonly { rule: string; path: RegExp; text: RegExp; reason: string }[] = [
  {
    rule: 'email',
    path: /(^|\/)licences\/LICENSE\./,
    text: /./,
    reason: 'authors named in the unchanged public licences of the targets',
  },
  {
    rule: 'email',
    path: /./,
    text: /@(?:example\.com|hatnote\.com)$/,
    reason: "addresses in the URL test data of boltons' public test suite",
  },
  {
    rule: 'email',
    path: /-boltons-b\d+\//,
    text: /@(?:tmp\.com|wikipedia\.org)$/,
    reason: "URLs with a user name in boltons' public tests/test_urlutils.py",
  },
];

export interface ScanReport {
  files: number;
  /** Never the matching text, only where it is. */
  findings: { rule: string; path: string; line: number }[];
  allowed: Record<string, number>;
}

const literal = (text: string): RegExp =>
  new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');

export function scanFolder(root: string, local: LocalValues): ScanReport {
  const patterns = Object.entries(PATTERNS);
  if (local.home) patterns.push(['local-home', literal(local.home)]);
  if (local.username) patterns.push(['local-username', literal(local.username)]);
  for (const email of local.emails ?? []) patterns.push(['local-email', literal(email)]);
  const report: ScanReport = { files: 0, findings: [], allowed: {} };
  for (const path of listFiles(root, '')) {
    const text = readFileSync(join(root, path), 'utf8');
    report.files++;
    for (const [rule, pattern] of patterns)
      for (const match of text.matchAll(pattern)) {
        const known = ALLOWED.find(
          (item) => item.rule === rule && item.path.test(path) && item.text.test(match[0]),
        );
        if (known) {
          const key = `${rule}: ${known.reason}`;
          report.allowed[key] = (report.allowed[key] ?? 0) + 1;
        } else {
          const line = text.slice(0, match.index).split('\n').length;
          report.findings.push({ rule, path, line });
        }
      }
  }
  return report;
}

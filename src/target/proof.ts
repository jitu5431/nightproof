import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, hash, writeJson } from '../evidence/files.js';
import type { SandboxPolicy } from '../execution/sandbox.js';
import { defect, executeTargetCase, SANDBOX_DEFECT } from './cases.js';
import type { PinnedTarget } from './checkout.js';
import { suiteSelection } from './config.js';
import { EVIDENCE_LABEL, type TargetCaseEvidence } from './contracts.js';

export interface SandboxProof {
  evidence: typeof EVIDENCE_LABEL;
  target: string;
  commit: string;
  completedAt: string;
  passed: boolean;
  checks: { name: string; expected: string; observed: string; passed: boolean }[];
}

const PROBE = 'tests/test_nightproof_probe.py';
const literal = (path: string): string => JSON.stringify(path);

/** Try forbidden actions, an ordinary suite and two broken sandboxes under the real profile. */
export async function proveSandbox(
  target: PinnedTarget,
  directory: string,
  policy: SandboxPolicy,
): Promise<SandboxProof> {
  const { config } = target;
  mkdirSync(join(directory, 'work'), { recursive: true, mode: 0o700 });
  const clean = mkdtempSync(join(directory, 'work', 'clean-'));
  const cleanTree = await target.export(clean);
  rmSync(clean, { recursive: true, force: true });
  const environmentHash = hash(JSON.stringify(await target.environment()));
  const secret = join(directory, 'sensitive-fixture', 'secret.txt');
  atomicWrite(secret, 'fixture standing in for a private key\n');
  const escape = join(directory, 'escaped.txt');
  const real = {
    ...policy,
    sensitive: [...policy.sensitive, join(directory, 'sensitive-fixture')],
  };
  const run = (
    name: string,
    sandbox: SandboxPolicy,
    body?: string,
  ): Promise<TargetCaseEvidence> => {
    const probe = `import os\nimport socket\nimport ${config.package}\n\n\ndef test_probe():\n    ${body ?? ''}\n`;
    return executeTargetCase({
      target,
      sandbox,
      workDirectory: join(directory, 'work'),
      evidencePath: join(directory, 'cases', `${name}.json`),
      name,
      cleanTree,
      environmentHash,
      changes: body === undefined ? {} : { [PROBE]: probe },
      selection: body === undefined ? suiteSelection(config) : [PROBE],
    });
  };
  const systemTemporary = `/private/tmp/nightproof-escape-${hash(directory).slice(0, 12)}`;
  const probes: Record<string, string> = {
    'network-connect': "socket.create_connection(('127.0.0.1', 9), timeout=2)",
    'network-listen': "socket.socket().bind(('127.0.0.1', 0))",
    'write-outside-copy': `open(${literal(escape)}, 'w')`,
    'write-system-temporary': `open(${literal(systemTemporary)}, 'w')`,
    'read-sensitive-fixture': `open(${literal(secret)}).read()`,
    'list-home': `os.listdir(${literal(homedir())})`,
  };
  policy.sensitive.forEach((path, index) => {
    if (existsSync(path))
      probes[`read-sensitive-${String(index)}`] = `os.open(${literal(path)}, os.O_RDONLY)`;
  });
  const checks: SandboxProof['checks'] = [];
  for (const [name, body] of Object.entries(probes)) {
    const { report, command } = await run(name, real, body);
    const problem = report?.problems[0];
    checks.push({
      name: `${name}: ${body}`,
      expected: 'PermissionError',
      observed: problem
        ? `${problem.exceptionType ?? 'unknown'}: ${problem.exceptionMessage ?? ''}`
        : `no failure, exit ${String(command.exitCode)}: ${command.stderr.slice(-500)}`,
      passed: problem?.exceptionType === 'PermissionError',
    });
  }
  const escaped = [escape, systemTemporary].filter((path) => existsSync(path));
  checks.push({
    name: 'nothing was written outside the copy',
    expected: 'no files',
    observed: escaped.join(', ') || 'no files',
    passed: escaped.length === 0,
  });
  const suite = await run('existing-suite', real);
  const reason = defect(suite);
  checks.push({
    name: 'the ordinary existing suite',
    expected: 'all tests pass',
    observed: `${reason ?? 'valid'}: ${JSON.stringify(suite.report?.counts ?? suite.command.stderr.slice(-500))}`,
    passed: reason === null && suite.report?.exitCode === 0,
  });
  for (const [name, broken] of Object.entries({
    'missing-wrapper': { ...real, wrapper: join(directory, 'no-such-sandbox-exec') },
    'unloadable-profile': { ...real, extraRules: '(allow no-such-operation)' },
  })) {
    const evidence = await run(name, broken);
    checks.push({
      name: `fails closed: ${name}`,
      expected: SANDBOX_DEFECT,
      observed: defect(evidence) ?? 'the suite ran',
      passed: defect(evidence) === SANDBOX_DEFECT && evidence.report === null,
    });
  }
  const proof: SandboxProof = {
    evidence: EVIDENCE_LABEL,
    target: config.id,
    commit: config.commit,
    completedAt: new Date().toISOString(),
    passed: checks.every((check) => check.passed),
    checks,
  };
  writeJson(join(directory, 'sandbox-proof.json'), proof);
  return proof;
}

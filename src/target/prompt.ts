export interface TargetPrompt {
  module: string;
  function: string;
  rule: string;
  definition: string;
  tests: string;
  /** Why the previous attempt was rejected. */
  feedback: string | null;
}

export function targetPrompt(input: TargetPrompt): string {
  return [
    'Write only Python pytest code for one NEW test file. No markdown and no explanation.',
    `The existing tests of ${input.module}.${input.function} miss one documented rule. Write the smallest regression test that fails if the rule is broken.`,
    `RULE: ${input.rule}`,
    `Import only public names defined in ${input.module}, using "from ${input.module} import ...", and pytest if needed.`,
    'Define one or more undecorated test_ functions without arguments. Use plain assert statements, or "with pytest.raises(SomeError):" around exactly one statement.',
    'No other imports, fixtures, marks, skips, xfail, classes, helper functions, private names, files, network or printing.',
    'The current source is correct: every test must pass on it. Do not propose source changes.',
    'Do not use tools, delegate, run commands, modify files or call another agent.',
    ...(input.feedback === null ? [] : [`YOUR PREVIOUS TEST WAS REJECTED: ${input.feedback}`]),
    'SOURCE:',
    input.definition,
    'EXISTING TESTS:',
    input.tests || '(none mention this code)',
  ].join('\n\n');
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { commands, judge, parseProblem } from '../public/check.js';

const PLACES = ['github', 'github-bash', 'package'];

function verdict(step, place, command) {
  return judge(step, place, command).verdict;
}

function reason(step, place, command) {
  return judge(step, place, command).reason;
}

test('the example rows in the spec', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test', place, 'npm test'), 'can');
    assert.equal(reason('npm test', place, 'npm test'), 'If `npm test` fails, so does the step.');
  }

  // Bash default shell has -e but no pipefail; shell: bash adds pipefail.
  // dash has neither. Sources: Bash manual "The Set Builtin" (-e, -o pipefail),
  // POSIX 2.9.2 Pipelines.
  assert.equal(verdict('npm test | tee log.txt', 'github', 'npm test'), 'cannot');
  assert.match(reason('npm test | tee log.txt', 'github', 'npm test'), /pipe passes on `tee log\.txt`'s result/);
  assert.match(reason('npm test | tee log.txt', 'github', 'npm test'), /shell: bash/);

  assert.equal(verdict('npm test | tee log.txt', 'github-bash', 'npm test'), 'can');
  assert.equal(reason('npm test | tee log.txt', 'github-bash', 'npm test'), 'Here a pipe fails if any part does.');

  assert.equal(verdict('npm test | tee log.txt', 'package', 'npm test'), 'cannot');
  assert.match(reason('npm test | tee log.txt', 'package', 'npm test'), /pipe passes on `tee log\.txt`'s result/);
  assert.match(reason('npm test | tee log.txt', 'package', 'npm test'), /bash -o pipefail -c 'npm test \| tee log\.txt'/);

  for (const place of PLACES) {
    assert.equal(verdict('npm test || true', place, 'npm test'), 'cannot');
    assert.equal(reason('npm test || true', place, 'npm test'), '`|| true` turns any failure into a pass. Take it off.');
  }
});

test('the changes suggested for "cannot" paste back as "can"', () => {
  assert.equal(verdict('set -o pipefail; npm test | tee log.txt', 'github', 'npm test'), 'can');
  assert.equal(verdict("bash -o pipefail -c 'npm test | tee log.txt'", 'package', 'npm test'), 'can');
  assert.equal(verdict('npm test', 'github', 'npm test'), 'can');
  assert.equal(verdict('set -e; npm test; echo done', 'package', 'npm test'), 'can');
  assert.equal(verdict('if npm test; then echo ok; else exit 1; fi', 'github', 'npm test'), 'can');
});

test('a failing && is exempt from bash -e, but still leaves the status failed', () => {
  // Bash manual, The Set Builtin: -e ignores failures in &&/|| except the final command.
  // `npm test && echo ok` alone exits 1 in every place; adding `; echo after` hides it.
  for (const place of PLACES) {
    assert.equal(verdict('npm test && echo ok', place, 'npm test'), 'can');
  }
  // bash -e does not exit on the exempt && failure, then echo after succeeds.
  assert.equal(verdict('npm test && echo ok; echo after', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('npm test && echo ok; echo after', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('npm test && true; echo done', 'github', 'npm test'), 'cannot');
});

test('bash -e stops a multi-line step, dash without -e keeps the last status', () => {
  // Bash manual -e exits on an unguarded failure; POSIX sh -c returns last command's status.
  const step = 'npm test\necho done';
  assert.equal(verdict(step, 'github', 'npm test'), 'can');
  assert.equal(verdict(step, 'github-bash', 'npm test'), 'can');
  assert.equal(verdict(step, 'package', 'npm test'), 'cannot');
  assert.match(reason(step, 'package', 'npm test'), /script ends with `echo done`/);
});

test('set controls errexit and pipefail for the commands that follow', () => {
  assert.equal(verdict('set +e; npm test; echo done', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('set -e; npm test; echo done', 'package', 'npm test'), 'can');
  assert.equal(verdict('set -o pipefail; npm test | tee log.txt', 'github', 'npm test'), 'can');
  assert.equal(verdict('set +o pipefail; npm test | tee log.txt', 'github-bash', 'npm test'), 'cannot');
  // dash treats `set -o pipefail` as a special-builtin error and exits non-interactively.
  assert.equal(verdict('set -o pipefail; npm test | tee log.txt', 'package', 'npm test'), 'can');
});

test('nested bash and sh -c get their own shell flags', () => {
  // A child shell does not inherit pipefail from the GitHub runner's shell.
  assert.equal(verdict("bash -c 'npm test | tee log.txt'", 'github-bash', 'npm test'), 'cannot');
  assert.equal(verdict("sh -c 'npm test | tee log.txt'", 'github-bash', 'npm test'), 'cannot');
  assert.equal(verdict("bash -eo pipefail -c 'npm test | tee log.txt'", 'github-bash', 'npm test'), 'can');
  assert.equal(verdict("bash -c 'npm test | tee log.txt'", 'package', 'npm test'), 'cannot');
  assert.equal(verdict("bash -o pipefail -c 'npm test | tee log.txt'", 'package', 'npm test'), 'can');

  const outer = "bash -c 'npm test | tee log.txt'";
  assert.deepEqual(commands(outer), [outer, 'npm test', 'tee log.txt']);
  // Choosing the outer shell command makes that command fail, not its contents.
  assert.equal(verdict(outer, 'github', outer), 'can');
});

test('a hidden condition matters only when it changes the result', () => {
  // grep(1): 0 if a line matched, 1 if none matched.
  for (const place of PLACES) {
    assert.equal(verdict('npm test || grep ok log', place, 'npm test'), 'unknown');
    assert.match(reason('npm test || grep ok log', place, 'npm test'), /Whether `grep ok log` succeeds/);
  }

  // If grep fails, && returns 1 and the step is failed; if it succeeds, the check fails.
  for (const place of PLACES) {
    assert.equal(verdict('grep ok log && npm test', place, 'npm test'), 'can');
  }

  // POSIX AND-OR list status: a failed left side of && makes the list fail.
  for (const place of PLACES) {
    assert.equal(verdict('[ -f x ] && npm test', place, 'npm test'), 'can');
    assert.equal(verdict('[ -f x ] || npm test', place, 'npm test'), 'unknown');
    assert.equal(verdict('if [ -f x ]; then npm test; fi', place, 'npm test'), 'unknown');
  }

  // In package place there is no -e: echo done masks both branches.
  assert.equal(verdict('[ -f x ] && npm test; echo done', 'github', 'npm test'), 'unknown');
  assert.equal(verdict('[ -f x ] && npm test; echo done', 'package', 'npm test'), 'cannot');

  // A hidden search after the check only matters when nothing turns it into
  // a pipe failure first. bash -e / dash end on grep's status; pipefail does not.
  assert.equal(verdict('npm test | grep ok log', 'github', 'npm test'), 'unknown');
  assert.equal(verdict('npm test | grep ok log', 'github-bash', 'npm test'), 'can');
  assert.equal(verdict('npm test | grep ok log', 'package', 'npm test'), 'unknown');
  assert.equal(verdict('npm test; grep ok log', 'github', 'npm test'), 'can');
  assert.equal(verdict('npm test; grep ok log', 'package', 'npm test'), 'unknown');
});

test('an if catches a failed check, negation inverts it, and & hides it', () => {
  const ifStep = 'if npm test; then echo ok; else echo fail; fi';
  for (const place of PLACES) {
    assert.equal(verdict(ifStep, place, 'npm test'), 'cannot');
    assert.match(reason(ifStep, place, 'npm test'), /`if` catches the failure/);
  }

  for (const place of PLACES) {
    assert.equal(verdict('! npm test', place, 'npm test'), 'cannot');
    assert.match(reason('! npm test', place, 'npm test'), /`!`/);
    assert.equal(verdict('npm test &', place, 'npm test'), 'cannot');
    assert.match(reason('npm test &', place, 'npm test'), /`&`/);
  }
});

test('command substitution status reaches an assignment, not a command argument', () => {
  // POSIX 2.9.1: an assignment's status is the last command substitution's status.
  // `echo "$(npm test)"` still returns echo's status.
  assert.equal(verdict('out=$(npm test); echo "$out"', 'github', 'npm test'), 'can');
  assert.equal(verdict('out=$(npm test); echo "$out"', 'package', 'npm test'), 'cannot');
  for (const place of PLACES) {
    assert.equal(verdict('echo "$(npm test)"', place, 'npm test'), 'cannot');
  }
  assert.deepEqual(commands('out=$(npm test); echo "$out"'), ['npm test', 'echo "$out"']);
  assert.deepEqual(commands('echo "$(npm test)"'), ['echo "$(npm test)"', 'npm test']);
});

test('an always-failing command on the other side still fails', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test || false', place, 'npm test'), 'can');
  }
});

test('compound commands and subshells follow bash -e and dash status rules', () => {
  assert.equal(verdict('(npm test); echo done', 'github', 'npm test'), 'can');
  assert.equal(verdict('(npm test); echo done', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('{ npm test; }; echo done', 'github', 'npm test'), 'can');
  assert.equal(verdict('{ npm test; }; echo done', 'package', 'npm test'), 'cannot');
  for (const place of PLACES) {
    assert.equal(verdict('for x in a b; do npm test; done', place, 'npm test'), 'can');
    assert.equal(verdict('for x in; do npm test; done', place, 'npm test'), 'cannot');
    assert.equal(verdict('case foo in foo) npm test;; esac', place, 'npm test'), 'can');
  }
  // Bash case fallthrough: ;& runs the next arm without matching its pattern.
  assert.equal(verdict('case a in a) echo one ;& b) npm test;; esac', 'github', 'npm test'), 'can');
});

test('commands: empty, assignments, redirections, and quoting', () => {
  assert.deepEqual(commands(''), []);
  assert.deepEqual(commands('FOO=bar'), []);
  assert.deepEqual(commands('FOO=$(date)'), ['date']);
  assert.deepEqual(commands('FOO=$(date) npm test'), ['date', 'npm test']);
  assert.deepEqual(commands("FOO=1 BAR='x y' npm test -- --runInBand > out.log 2>&1"), ['npm test -- --runInBand']);
  assert.deepEqual(commands('npm test > log.txt 2>&1 | tee out.txt'), ['npm test', 'tee out.txt']);
  assert.deepEqual(commands("# npm test\nnpm test # trailing"), ['npm test']);
  assert.deepEqual(commands('cat <<EOF\nnpm test\nEOF\necho done'), ['cat', 'echo done']);
});

test('commands: order and nesting, with duplicates listed once', () => {
  assert.deepEqual(
    commands('echo "$(date)"; bash -c \'npm test | tee log.txt\''),
    ['echo "$(date)"', 'date', "bash -c 'npm test | tee log.txt'", 'npm test', 'tee log.txt'],
  );
  assert.deepEqual(commands('npm test; npm test'), ['npm test']);
  assert.deepEqual(commands('npm test; npm test'), commands('npm test'));
  assert.equal(verdict('npm test || true; npm test', 'package', 'npm test'), 'can');
  assert.equal(verdict('npm test || true; npm test', 'github', 'npm test'), 'can');
  assert.deepEqual(commands('out=`date`'), ['date']);
  assert.deepEqual(commands('/bin/bash -c \'npm test\''), ["/bin/bash -c 'npm test'", 'npm test']);
  assert.deepEqual(commands('bash -eo pipefail -c \'npm test\''), ["bash -eo pipefail -c 'npm test'", 'npm test']);
});

test('workflow run: and package.json wrappers are read by both functions', () => {
  assert.deepEqual(commands('run: npm test | tee log.txt'), ['npm test', 'tee log.txt']);
  assert.equal(verdict('run: npm test | tee log.txt', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('run: npm test | tee log.txt', 'github-bash', 'npm test'), 'can');

  assert.deepEqual(commands('- run: |\n    npm test\n    echo done'), ['npm test', 'echo done']);
  assert.equal(verdict('- run: |\n    npm test\n    echo done', 'github', 'npm test'), 'can');
  assert.equal(verdict('- run: |\n    npm test\n    echo done', 'package', 'npm test'), 'cannot');

  assert.deepEqual(commands('run: >\n  npm test\n  | tee log.txt'), ['npm test', 'tee log.txt']);

  const packageLine = '"test": "npm test \\u007c tee log.txt",';
  assert.deepEqual(commands(packageLine), ['npm test', 'tee log.txt']);
  assert.equal(verdict(packageLine, 'package', 'npm test'), 'cannot');
  assert.equal(verdict(packageLine, 'github-bash', 'npm test'), 'can');

  assert.deepEqual(
    commands('"test": "npm test && echo \\"ok\\""'),
    ['npm test', 'echo "ok"'],
  );
});

test('judge throws when the command is not one commands() returned', () => {
  assert.throws(() => judge('npm test', 'github', 'npm run lint'), /not in the step/i);
  assert.throws(() => judge('npm test', 'github', ''), /not in the step/i);
  assert.throws(() => judge('npm test', 'nope', 'npm test'), /Unknown place/);
});

test('parseProblem reports the broken part without judging a command', () => {
  assert.equal(parseProblem(''), null);
  assert.equal(parseProblem('npm test'), null);
  assert.match(parseProblem('npm test |'), /`\|` has no command after it/);
  assert.match(parseProblem("npm test 'unclosed"), /single quote is not closed/);
});

test('a broken shell is unknown, names the broken part, and keeps partial commands', () => {
  const broken = [
    ['npm test |', ['npm test'], /`\|` has no command after it/],
    ['npm test &&', ['npm test'], /`&&` has no command after it/],
    ['npm test && ;', ['npm test'], /`&&` has no command after it/],
    ["npm test 'unclosed", ['npm test'], /single quote is not closed/],
    ['npm test "unclosed', ['npm test'], /double quote is not closed/],
    ['npm test $(echo hi', ['npm test'], /command substitution `\$\(` is not closed/],
    ['if npm test; then echo ok', ['npm test', 'echo ok'], /`if` has no `fi`/],
    ['then echo hi', [], /unexpected `then`/],
    ["bash -c 'npm test |'", ["bash -c 'npm test |'", 'npm test'], /in `bash -c`.*`\|` has no command after it/],
  ];

  for (const [step, expectedCommands, pattern] of broken) {
    assert.deepEqual(commands(step), expectedCommands, step);
    for (const place of PLACES) {
      // judge does not validate the command when the shell cannot parse the step.
      const answer = judge(step, place, 'not-a-command');
      assert.equal(answer.verdict, 'unknown', `${step} in ${place}`);
      assert.match(answer.reason, pattern, `${step} in ${place}`);
    }
  }
});

test('conditions on the machine that are not in the paste can go either way', () => {
  for (const place of PLACES) {
    for (const step of [
      'command -v npm || npm test',
      'which npm || npm test',
      'type npm || npm test',
      'hash npm || npm test',
    ]) {
      assert.equal(verdict(step, place, 'npm test'), 'unknown', `${step} in ${place}`);
      assert.match(reason(step, place, 'npm test'), /not in the paste/);
    }
    assert.equal(verdict('command -v npm && npm test', place, 'npm test'), 'can');
  }
});

test('a broken pipe with a lone ! after it is a parse error', () => {
  assert.match(parseProblem('npm test | ! tee log.txt'), /unexpected `!`/);
  assert.deepEqual(commands('npm test | ! tee log.txt'), ['npm test']);
  assert.equal(verdict('npm test | ! tee log.txt', 'github', 'npm test'), 'unknown');
});

test('subshells and function calls do not keep an inner && exemption', () => {
  for (const place of PLACES) {
    assert.equal(verdict('set -e; (npm test && echo ok); echo done', place, 'npm test'), 'can');
    assert.equal(verdict('set -e; f() { npm test && echo ok; }; f; echo done', place, 'npm test'), 'can');
    assert.equal(verdict('set -e; (npm test || echo ok); echo done', place, 'npm test'), 'cannot');
  }
});

test('suggested changes for "cannot" really paste back and also pass when the check passes', () => {
  const trailing = 'npm test | tee log.txt; echo done';
  const wrapped = reason(trailing, 'package', 'npm test');
  assert.match(wrapped, /bash -eo pipefail -c 'npm test \| tee log\.txt; echo done'/);
  assert.equal(verdict("bash -eo pipefail -c 'npm test | tee log.txt; echo done'", 'package', 'npm test'), 'can');

  for (const [step, place] of [
    ['echo "$(npm test)"', 'package'],
    ['npm test && echo ok; echo after', 'package'],
    ['bash -c "npm test; echo done"', 'package'],
    ['npm test || true; echo done', 'package'],
    ['! npm test; echo done', 'package'],
  ]) {
    assert.match(reason(step, place, 'npm test'), /Run `npm test` on its own instead\./, step);
    assert.equal(verdict('npm test', place, 'npm test'), 'can');
  }
});

test('commands: nested substitutions inside parameter expansion are listed', () => {
  assert.deepEqual(commands('FOO=${BAR:-$(date)}'), ['date']);
  assert.deepEqual(commands('echo ${X:-$(date)}'), ['echo ${X:-$(date)}', 'date']);
  assert.deepEqual(commands('echo "${X:-$(date)}"'), ['echo "${X:-$(date)}"', 'date']);
});

test('a workflow expression is missing text that could change the verdict', () => {
  for (const place of PLACES) {
    for (const step of [
      'npm test ${{ inputs.option }}',
      'npm test -- ${{ inputs.option }}',
      'npm test "${{ github.event.inputs.option }}"',
      'run: npm test ${{ inputs.option }}',
      'npm test | tee ${{ inputs.option }}',
      'npm test || ${{ inputs.option }}',
    ]) {
      const command = commands(step).find((item) => item.includes('npm test'));
      const answer = judge(step, place, command);
      assert.equal(answer.verdict, 'unknown', `${step} in ${place}`);
      assert.match(answer.reason, /\$\{\{/, step);
      assert.match(answer.reason, /not in the paste/, step);
    }
    assert.equal(verdict('npm test || true', place, 'npm test'), 'cannot');
  }
});

test('bash-only redirection &> backgrounds the check under dash', () => {
  for (const step of [
    'npm test &> log.txt',
    'npm test &>> log.txt',
    '"test": "npm test &> log.txt"',
  ]) {
    assert.equal(verdict(step, 'github', 'npm test'), 'can');
    assert.equal(verdict(step, 'github-bash', 'npm test'), 'can');
    const answer = judge(step, 'package', 'npm test');
    assert.equal(answer.verdict, 'cannot', step);
    assert.match(answer.reason, /In dash/);
    assert.match(answer.reason, /&>/);
  }
  const simple = judge('npm test &> log.txt', 'package', 'npm test');
  assert.match(simple.reason, /npm test > log\.txt 2>&1/);
  assert.equal(verdict('npm test > log.txt 2>&1', 'package', 'npm test'), 'can');
  assert.equal(verdict('npm test > log.txt 2>&1', 'github', 'npm test'), 'can');

  // `&>` inside sh -c is dash too; inside bash -c it is bash.
  assert.equal(verdict('sh -c "npm test &> log.txt"', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('bash -c "npm test &> log.txt"', 'github', 'npm test'), 'can');
});

test('[[ is a command that always fails under dash, not a condition', () => {
  assert.equal(verdict('[[ -f x ]] || npm test', 'github', 'npm test'), 'unknown');
  assert.equal(verdict('[[ -f x ]] || npm test', 'package', 'npm test'), 'can');
  assert.equal(verdict('[[ -f x ]] && npm test', 'package', 'npm test'), 'can');
  assert.equal(verdict('if [[ -f x ]]; then npm test; fi', 'package', 'npm test'), 'cannot');
});

test('a workflow expression after the check does not hide a failure under bash -e', () => {
  for (const step of [
    'npm test\necho "Commit: ${{ github.sha }}"',
    'npm test; echo "Commit: ${{ github.sha }}"',
    'run: |\n  npm test\n  echo "Commit: ${{ github.sha }}"',
  ]) {
    const github = judge(step, 'github', 'npm test');
    assert.equal(github.verdict, 'can', step);
    assert.equal(github.reason, 'If `npm test` fails, so does the step.');
    assert.equal(verdict(step, 'github-bash', 'npm test'), 'can');
  }
  // Under package.json there is no -e, so the later line still runs and is
  // reached; arbitrary substituted text there can change the final status.
  assert.equal(verdict('npm test\necho "Commit: ${{ github.sha }}"', 'package', 'npm test'), 'unknown');
});

test('a workflow expression in the same command list as the check still matters', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test && echo "${{ github.sha }}"', place, 'npm test'), 'unknown');
  }
});

test('dash pipefail explains Ubuntu 24.04 and 26.04 and offers a change that works on both', () => {
  const step = 'set -o pipefail; npm test | tee log.txt';
  const answer = judge(step, 'package', 'npm test');
  assert.equal(answer.verdict, 'can');
  assert.match(answer.reason, /Ubuntu 24\.04/);
  assert.doesNotMatch(answer.reason, /macOS/);
  assert.match(answer.reason, /exit 2 before `npm test` runs/);
  assert.match(answer.reason, /even when the check passes/);
  assert.match(answer.reason, /Ubuntu 26\.04/);
  assert.match(answer.reason, /pipe fails if any part does/);
  assert.match(answer.reason, /`bash -o pipefail -c 'npm test \| tee log\.txt'` works on both/);

  const changed = "bash -o pipefail -c 'npm test | tee log.txt'";
  assert.equal(verdict(changed, 'package', 'npm test'), 'can');
  assert.equal(verdict(changed, 'github', 'npm test'), 'can');
});

test('the dash reason tells a Mac reader the truth', () => {
  const said = reason('set -o pipefail; npm test | tee log.txt', 'package', 'npm test');
  assert.match(said, /^Older dash \(Ubuntu 24\.04\) /);
  assert.match(said, /Newer dash \(Ubuntu 26\.04\) and a Mac's `sh` have it, so the pipe fails/);
});

test('dash pipefail variants all get the same both-version reason and a working change', () => {
  const steps = [
    'set -eo pipefail; npm test | tee log.txt',
    'set -euo pipefail; npm test | tee log.txt',
    'set -e -o pipefail; npm test | tee log.txt',
    'set -o errexit -o pipefail; npm test | tee log.txt',
    'set -o pipefail\nnpm test | tee log.txt',
  ];
  for (const step of steps) {
    const answer = judge(step, 'package', 'npm test');
    assert.equal(answer.verdict, 'can', step);
    assert.match(answer.reason, /Ubuntu 24\.04.*exit 2/s, step);
    assert.match(answer.reason, /Ubuntu 26\.04.*pipe fails if any part does/s, step);
    const match = answer.reason.match(/`(bash [^`]+)` works on both/);
    assert.ok(match, step);
    assert.equal(verdict(match[1], 'package', 'npm test'), 'can', step);
  }
});

test('dash pipefail after the pipe or with +o says what each dash does', () => {
  const after = judge('npm test | tee log.txt; set -o pipefail', 'package', 'npm test');
  assert.equal(after.verdict, 'can');
  assert.match(after.reason, /Ubuntu 24\.04.*exit 2/s);
  assert.match(after.reason, /Ubuntu 26\.04.*after the pipe.*tee log\.txt/s);
  assert.match(after.reason, /`bash -o pipefail -c 'npm test \| tee log\.txt'` works on both/);

  const plus = judge('set +o pipefail; npm test | tee log.txt', 'package', 'npm test');
  assert.equal(plus.verdict, 'can');
  assert.match(plus.reason, /Ubuntu 24\.04.*exit 2/s);
  assert.match(plus.reason, /Ubuntu 26\.04.*turns it off.*tee log\.txt/s);
  assert.match(plus.reason, /works on both/);

  const trailing = judge('set -o pipefail; npm test | tee log.txt; echo done', 'package', 'npm test');
  assert.equal(trailing.verdict, 'can');
  assert.match(trailing.reason, /Ubuntu 26\.04.*still pass/s);
  assert.match(trailing.reason, /`bash -eo pipefail -c 'npm test \| tee log\.txt; echo done'` works on both/);
});

test('sh -c gets the dash pipefail reason in GitHub places too', () => {
  const step = "sh -c 'set -o pipefail; npm test | tee log.txt'";
  for (const place of PLACES) {
    const answer = judge(step, place, 'npm test');
    assert.equal(answer.verdict, 'can', place);
    assert.match(answer.reason, /Ubuntu 24\.04.*exit 2 before `npm test` runs/s, place);
    assert.match(answer.reason, /Ubuntu 26\.04.*pipe fails if any part does/s, place);
    const match = answer.reason.match(/`(bash [^`]+)` works on both/);
    assert.ok(match, place);
    assert.equal(verdict(match[1], place, 'npm test'), 'can', place);
  }

  const bashStep = "bash -c 'set -o pipefail; npm test | tee log.txt'";
  assert.equal(reason(bashStep, 'github', 'npm test'), 'If `npm test` fails, so does the step.');
});

test('commands: a line continuation joins the word without staying in the command text', () => {
  const continued = 'npm te' + '\\' + '\n' + 'st | tee log.txt';
  assert.deepEqual(commands(continued), ['npm test', 'tee log.txt']);
  assert.equal(verdict(continued, 'github-bash', 'npm test'), 'can');
  const quoted = 'echo "a' + '\\' + '\n' + 'b"';
  assert.deepEqual(commands(quoted), ['echo "ab"']);
});

test('wait $! reports a background check failure', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test & wait $!', place, 'npm test'), 'can');
  }
  assert.equal(verdict('npm test & wait "$!"', 'github', 'npm test'), 'can');
  assert.equal(verdict('npm test & wait $!; echo done', 'github', 'npm test'), 'can');
  assert.equal(verdict('npm test & wait $!; echo done', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('npm test & echo hi & wait $!', 'github', 'npm test'), 'cannot');
});

test('deep nesting is reported as a parse problem instead of overflowing the stack', () => {
  const parens = '('.repeat(5000);
  assert.match(parseProblem(parens), /nesting is too deep/);
  assert.deepEqual(commands(parens), []);
  assert.equal(verdict(parens, 'github', 'x'), 'unknown');

  const nested = 'echo ' + '$(echo '.repeat(200) + 'hi' + ')'.repeat(200);
  assert.match(parseProblem(nested), /nesting is too deep/);
  assert.equal(verdict(nested, 'github', 'x'), 'unknown');

  const param = 'echo ' + '${x:-'.repeat(150) + 'hi' + '}'.repeat(150);
  assert.match(parseProblem(param), /nesting is too deep/);
  assert.equal(verdict(param, 'github', 'x'), 'unknown');
});

test('a background list keeps errexit in its own shell', () => {
  assert.equal(verdict('{ false; echo hi; } & wait $!', 'github', 'false'), 'can');
  assert.equal(verdict('{ false; echo hi; } & wait $!', 'package', 'false'), 'cannot');
});

test('line continuations keep source spans and suggestions intact', () => {
  const continued = 'set -o pipe' + '\\' + '\n' + 'fail; npm test | tee log.txt';
  const result = judge(continued, 'package', 'npm test');
  assert.equal(result.verdict, 'can');
  assert.match(result.reason, /bash -o pipefail -c 'npm test \| tee log\.txt'/);
  assert.equal(verdict("bash -o pipefail -c 'npm test | tee log.txt'", 'github', 'npm test'), 'can');

  const spaced = 'set -o pipefail ' + '\\' + '\n' + '; npm test | tee log.txt';
  const second = judge(spaced, 'package', 'npm test');
  assert.equal(second.verdict, 'can');
  assert.match(second.reason, /bash -o pipefail -c 'npm test \| tee log\.txt'/);
});

test('line continuations inside command substitutions leave single-quoted text alone', () => {
  const inner = "echo 'b" + '\\' + '\n' + "c'";
  const outer = 'echo "a$(' + inner + ')"';
  assert.deepEqual(commands(outer), [outer, inner]);
});

test('continued reserved words are still keywords', () => {
  const good = 'if true; th' + '\\' + '\n' + 'en npm test; fi';
  assert.equal(parseProblem(good), null);
  assert.equal(verdict(good, 'github', 'npm test'), 'can');

  const bad = 'npm test; th' + '\\' + '\n' + 'en echo hi';
  assert.match(parseProblem(bad), /unexpected `then`/);
  assert.equal(verdict(bad, 'github', 'npm test'), 'unknown');
});

test('background checks that are waited are explained by what decides the result', () => {
  assert.equal(verdict('npm test & wait $!; echo done', 'package', 'npm test'), 'cannot');
  assert.equal(
    reason('npm test & wait $!; echo done', 'package', 'npm test'),
    "The script ends with `echo done`, whose success is the step's result. Add `set -e` at the top or put the check last.",
  );
  assert.equal(verdict('npm test & wait $! || true', 'github', 'npm test'), 'cannot');
  assert.equal(reason('npm test & wait $! || true', 'github', 'npm test'), '`|| true` turns any failure into a pass. Take it off.');
});

test('CRLF line continuations are handled everywhere', () => {
  const crlf = '\\\r\n';
  const piped = 'npm test ' + crlf + '| tee log.txt';
  assert.deepEqual(commands(piped), ['npm test', 'tee log.txt']);
  assert.equal(verdict(piped, 'github', 'npm test'), 'cannot');
  assert.equal(verdict('npm test ' + crlf + '&& echo done', 'github', 'npm test'), 'can');
  assert.deepEqual(commands('echo "a' + crlf + 'b"'), ['echo "ab"']);
  const setStep = 'set -o "pipe' + crlf + 'fail"; npm test | tee log.txt';
  assert.equal(verdict(setStep, 'package', 'npm test'), 'can');
  assert.match(reason(setStep, 'package', 'npm test'), /pipefail/);
});

test('line continuations inside operators and expansions parse like the shell', () => {
  assert.deepEqual(commands('npm test &' + '\\\n' + '& echo ok'), ['npm test', 'echo ok']);
  assert.equal(parseProblem('npm test |' + '\\\n' + '| echo ok'), null);
  assert.deepEqual(commands('echo $' + '\\\n' + '(echo hi)'), ['echo $(echo hi)', 'echo hi']);
  assert.equal(parseProblem('npm test &' + crlf() + '& echo ok'), null);
});

function crlf() {
  return '\\\r\n';
}

test('wait only treats an expanded $! as the last background job', () => {
  assert.equal(verdict("npm test & wait '$!'", 'github', 'npm test'), 'unknown');
  assert.equal(verdict('npm test & wait "$!"', 'github', 'npm test'), 'can');
});

test('nesting depth is reported as a check limit, not a shell syntax error', () => {
  const deep = '( '.repeat(100) + 'echo hi' + ' )'.repeat(100);
  assert.equal(reason(deep, 'github', 'echo hi'), 'The step is nested too deeply to check.');
});

test('many conditional and background pairs do not multiply states', { timeout: 2000 }, () => {
  const step = Array.from(
    { length: 20 },
    () => '[ -f .env ] && cp .env x\nnpm start &',
  ).join('\n') + '\nnpm test';
  assert.equal(verdict(step, 'github', 'npm test'), 'can');
});

test('wait follows variables assigned from $!', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test & pid=$!; wait $pid', place, 'npm test'), 'can', place);
    assert.equal(verdict('npm test & pid=$!\nwait $pid', place, 'npm test'), 'can', place);
    assert.equal(verdict('npm test & PID=$!; wait "$PID"', place, 'npm test'), 'can', place);
    assert.equal(verdict('npm test & pid=$!; wait "$pid"', place, 'npm test'), 'can', place);
    assert.equal(
      verdict('npm test & p=$!; npm start & q=$!; wait $p && wait $q', place, 'npm test'),
      'can',
      place,
    );
  }
});

test('waits in bash subshells and pipelines are not treated as deciding the step', () => {
  for (const place of ['github', 'github-bash']) {
    assert.equal(verdict('npm test & (wait $!)', place, 'npm test'), 'unknown', place);
  }
  assert.equal(verdict('npm test & (wait $!)', 'package', 'npm test'), 'can');
  assert.equal(verdict('npm test & wait $! | tee log.txt', 'github-bash', 'npm test'), 'unknown');
  assert.equal(verdict('npm test & wait $! | tee log.txt', 'github', 'npm test'), 'cannot');
});

test('disown makes wait succeed in bash, not in dash', () => {
  for (const place of ['github', 'github-bash']) {
    assert.equal(verdict('npm test & disown; wait $!', place, 'npm test'), 'cannot', place);
  }
  assert.equal(verdict('npm test & disown; wait $!', 'package', 'npm test'), 'can');
});

test('dash pipefail changes keep the other set options', () => {
  const step = 'set -euo pipefail; npm run build; npm test | tee log.txt';
  const answer = judge(step, 'package', 'npm test');
  assert.equal(answer.verdict, 'can');
  const match = answer.reason.match(/`(bash [^`]+)` works on both/);
  assert.ok(match, answer.reason);
  assert.match(match[1], /set -eu;/);
  assert.equal(verdict(match[1], 'package', 'npm run build'), 'can');
});

test('dash pipefail changes never leave an empty shell block', () => {
  const step = 'if true; then set -o pipefail; fi; npm test | tee log.txt';
  const answer = judge(step, 'package', 'npm test');
  assert.equal(answer.verdict, 'can');
  const match = answer.reason.match(/`(bash [^`]+)` works on both/);
  assert.ok(match, answer.reason);
  assert.match(match[1], /if true; then :; fi; npm test \| tee log\.txt/);
  assert.equal(parseProblem(match[1]), null);
});

test('background wait variables follow reassignment, export and unset', () => {
  for (const place of PLACES) {
    assert.equal(verdict('npm test & p=$!; p=; wait $p', place, 'npm test'), 'cannot', place);
    assert.equal(verdict('npm test & p=$!; p=; wait "$p"', place, 'npm test'), 'can', place);
    assert.equal(verdict('npm test & p=$!; unset p; wait $p', place, 'npm test'), 'cannot', place);
    assert.equal(verdict('npm test & export p=$!; wait $p', place, 'npm test'), 'can', place);
  }
});

test('disown is a missing builtin in dash', () => {
  assert.equal(verdict('npm test & disown', 'package', 'npm test'), 'can');
  assert.equal(verdict('npm test & wait $!; disown', 'package', 'npm test'), 'can');
});

test('a newline after |, || or && continues the same command', () => {
  assert.equal(parseProblem('npm test |\ntee out.txt'), null);
  assert.deepEqual(commands('npm test |\ntee out.txt'), ['npm test', 'tee out.txt']);
  assert.equal(verdict('npm test |\ntee out.txt', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('npm test |\ntee out.txt', 'github-bash', 'npm test'), 'can');

  assert.equal(parseProblem('npm ci &&\nnpm test'), null);
  assert.deepEqual(commands('npm ci &&\nnpm test'), ['npm ci', 'npm test']);
  for (const place of PLACES) {
    assert.equal(verdict('npm ci &&\nnpm test', place, 'npm test'), 'can', place);
  }
  assert.equal(parseProblem('npm test ||\ntrue'), null);
  assert.equal(verdict('npm test ||\ntrue', 'github', 'npm test'), 'cannot');
  assert.match(parseProblem('npm test |\n'), /has no command after it/);
});

test('exit $? follows the status the step actually ends with', () => {
  assert.equal(verdict('npm test | tee out.txt\nexit $?', 'github', 'npm test'), 'cannot');
  assert.equal(verdict('npm test | tee out.txt\nexit $?', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('npm test | tee out.txt\nexit $?', 'github-bash', 'npm test'), 'can');
  for (const place of PLACES) {
    assert.equal(verdict('npm test || true\nexit $?', place, 'npm test'), 'cannot', place);
    assert.equal(
      verdict('set +e\nnpm test\nnpm run lint\nstatus=$?\nexit $status', place, 'npm test'),
      'cannot',
      place,
    );
    assert.equal(
      verdict('set +e\nnpm test\nstatus=$?\nexit $status', place, 'npm test'),
      'can',
      place,
    );
  }
});

test('a copied workflow step and two package.json script lines are read as what runs', () => {
  const named = '- name: Test\n  run: npm test | tee out.txt';
  assert.deepEqual(commands(named), ['npm test', 'tee out.txt']);
  assert.equal(verdict(named, 'github', 'npm test'), 'cannot');

  const block = '- name: Test\n  run: |\n    npm test\n    echo done';
  assert.deepEqual(commands(block), ['npm test', 'echo done']);
  assert.equal(verdict(block, 'github', 'npm test'), 'can');
  assert.equal(verdict(block, 'package', 'npm test'), 'cannot');

  const scripts = '"test": "npm test",\n"lint": "npm run lint"';
  assert.deepEqual(commands(scripts), ['npm test', 'npm run lint']);
  assert.equal(verdict(scripts, 'github', 'npm test'), 'can');
  assert.equal(verdict(scripts, 'github', 'npm run lint'), 'can');
  assert.doesNotMatch(reason(scripts, 'github', 'npm test'), /lint/);
});

test('status saved from $? follows || and if rows', () => {
  for (const place of PLACES) {
    assert.equal(verdict('set +e\nnpm test || status=$?\nexit $status', place, 'npm test'), 'can', place);
    assert.equal(
      verdict('set +e\nif npm test; then echo ok; else status=$?; fi\nexit $status', place, 'npm test'),
      'can',
      place,
    );
  }
});

test('run: inside a shell step is not a workflow wrapper', () => {
  const heredoc = "cat <<'EOF' > notes\nrun: info\nEOF\nnpm test";
  assert.deepEqual(commands(heredoc), ['cat', 'npm test']);
  assert.equal(verdict(heredoc, 'github', 'npm test'), 'can');
  const shell = 'npm test\nrun: echo hi';
  assert.deepEqual(commands(shell), ['npm test', 'run: echo hi']);
  assert.equal(verdict(shell, 'github', 'npm test'), 'can');
});

test('multiple package.json scripts with a broken one report the parse error', () => {
  const bad = '"test": "npm test",\n"bad": "if then"';
  assert.match(parseProblem(bad), /`if` has no `fi`/);
  const answer = judge(bad, 'github', 'npm test');
  assert.equal(answer.verdict, 'unknown');
  assert.match(answer.reason, /`if` has no `fi`/);
});

test('exit $var reads numeric and unset status assignments', () => {
  assert.equal(verdict('npm test\nstatus=0\nexit $status', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('npm test\nunset status\nexit $status', 'package', 'npm test'), 'cannot');
});

test('a small paste that explodes in size returns Can\'t tell quickly', async () => {
  const { spawnSync } = await import('node:child_process');
  const checkUrl = new URL('../public/check.js', import.meta.url).href;
  const script = `
    import { judge } from ${JSON.stringify(checkUrl)};
    const grepStep = 'npm test' + ' | grep x'.repeat(24);
    const ifStep = Array.from({ length: 16 }, (_, i) =>
      'if [ -z "$X' + (i + 1) + '" ]; then X' + (i + 1) + '=""; fi').join('\\n') + '\\nnpm test';
    console.log(judge(ifStep, 'github', 'npm test').verdict);
    for (const step of [grepStep, grepStep + ' && true']) {
      const answer = judge(step, 'github', 'npm test');
      console.log(answer.verdict, answer.reason);
    }
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 2000,
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines.shift(), 'can');
  for (const line of lines) {
    assert.equal(line, "unknown The step is too complex to check.");
  }
});

test('return inside a called function carries its failure to the step', () => {
  for (const step of [
    'check() {\n  npm test || return 1\n}\ncheck',
    'check() { npm test || return 1; }\ncheck',
  ]) {
    for (const place of PLACES) {
      assert.equal(verdict(step, place, 'npm test'), 'can', `${place}: ${step}`);
    }
  }
});

test('redirections after groups and compound commands parse', () => {
  const steps = [
    '{ npm test; } >> out.md',
    'if true; then npm test; fi >> out.md',
    'for x in a; do npm test; done >> out.md',
  ];
  for (const step of steps) {
    assert.equal(parseProblem(step), null, step);
    assert.deepEqual(commands(step), step.startsWith('if') ? ['true', 'npm test'] : ['npm test'], step);
    assert.equal(verdict(step, 'github', 'npm test'), 'can', step);
  }
  assert.equal(parseProblem('while false; do npm test; done >> out.md'), null);
  assert.equal(verdict('while false; do npm test; done >> out.md', 'github', 'npm test'), 'cannot');
});

test('return only exits the function state, not sibling states or subshells', () => {
  for (const place of PLACES) {
    assert.equal(
      verdict('check() {\n  if [ -z "$X" ]; then return 0; fi\n  npm test\n}\ncheck', place, 'npm test'),
      'unknown',
      place,
    );
    assert.equal(
      verdict('check() {\n  if [ -z "$X" ]; then npm test; else return 0; fi\n}\ncheck', place, 'npm test'),
      'unknown',
      place,
    );
  }
  assert.equal(verdict('check() {\n  ( return 0 )\n  npm test\n}\ncheck', 'github', 'npm test'), 'can');
});

test('top-level return ends a dash script and compound redirection targets are checked for expressions', () => {
  assert.equal(verdict('return 0\nnpm test', 'package', 'npm test'), 'cannot');
  const step = 'npm test\n{ echo ok; } > "${{ github.event.inputs.log }}"';
  assert.equal(verdict(step, 'package', 'npm test'), 'unknown');
  assert.match(reason(step, 'package', 'npm test'), /\$\{\{ github\.event\.inputs\.log \}\}/);
});

test('wait for status after npm test stays can', () => {
  for (const place of PLACES) {
    assert.equal(verdict('set +e\nnpm test\nstatus=$?\nexit $status', place, 'npm test'), 'can', place);
  }
});

test('a function that returns a variable gives what the variable holds', () => {
  const report = 'report() {\n  local rc=0\n  npm run report || rc=$?\n  return $rc\n}\n';
  for (const place of PLACES) {
    assert.equal(verdict(`${report}npm test || true\nreport`, place, 'npm test'), 'cannot', place);
    assert.equal(verdict('f() { local rc=1; true; }\nrc=0\nnpm test || true\nf\nexit $rc', place, 'npm test'), 'cannot', place);
    assert.equal(verdict('f() { rc=1; }\nrc=0\nnpm test || f\nexit $rc', place, 'npm test'), 'can', place);
  }
});

test('a count of failures reaches the exit', () => {
  for (const place of ['github', 'github-bash']) {
    for (const raise of ['((failed+=1))', '((failed++)) || true', 'let failed+=1', 'failed=$((failed + 1))']) {
      assert.equal(verdict(`set +e\nfailed=0\nnpm test || ${raise}\nexit $failed`, place, 'npm test'), 'can', raise);
      assert.equal(verdict(`set +e\nfailed=0\nnpm run lint || ${raise}\nnpm test\nexit $failed`, place, 'npm test'), 'cannot', raise);
    }
  }
  assert.equal(verdict('set +e\nnpm run lint; a=$?\nnpm test; b=$?\nexit $((a + b))', 'package', 'npm test'), 'can');
});

test('PIPESTATUS gives the first command of the last pipe', () => {
  assert.equal(verdict('set +e\nnpm test | tee log.txt\nexit ${PIPESTATUS[0]}', 'github', 'npm test'), 'can');
  assert.equal(verdict('npm test | tee log.txt\necho done\nexit ${PIPESTATUS[0]}', 'github', 'npm test'), 'cannot');
});

test('a saved status compared with zero decides', () => {
  for (const place of PLACES) {
    const start = 'code=0\nnpm test || code=$?\n';
    assert.equal(verdict(`${start}if [ $code -ne 0 ]; then exit 1; fi`, place, 'npm test'), 'can', place);
    assert.equal(verdict(`${start}if [ "$code" -eq 0 ]; then echo ok; fi`, place, 'npm test'), 'cannot', place);
    assert.equal(verdict('set +e\nnpm test\nif [ $? -ne 0 ]; then exit 1; fi', place, 'npm test'), 'can', place);
  }
});

test('a value the paste does not settle is never firm', () => {
  for (const step of ['rc=0\nnpm test || rc=1\nsource ./env.sh\nexit $rc', 'rc=0\nnpm test || rc=$(cat code.txt)\nexit $rc', 'npm test &\nwait 12345']) {
    assert.equal(verdict(step, 'github', 'npm test'), 'unknown', step);
  }
});

test('a pasted workflow step is read by its keys', () => {
  const cannot = [
    '- run: |\n    npm test || true\n  if: always()',
    '- run: >\n    npm test\n    || true\n  env:\n    CI: true',
    '- name: Test\n  # flaky\n  run: npm test || true',
    '- name: Test\n  env:\n    # quiet\n    CI: true\n  run: "npm test || true"',
    '- name: Test\n  env:\n    LIST: |\n      run: npm run lint\n  run: |\n    npm test | tee log.txt',
    'run: npm test\n  || true',
    'run: |\n        npm test || true\n      env:\n        CI: true',
  ];
  for (const step of cannot) {
    assert.deepEqual(commands(step).includes('npm test'), true, step);
    assert.equal(verdict(step, 'github', 'npm test'), 'cannot', step);
  }
  assert.equal(verdict('- run: |\n    npm test && echo ok\n  working-directory: web', 'github-bash', 'npm test'), 'can');
});

test('a pasted shell: line is taken at its word', () => {
  assert.equal(verdict('- run: npm test | tee log.txt\n  shell: bash', 'github', 'npm test'), 'can');
  assert.equal(verdict('- run: npm test\n  shell: pwsh', 'github', 'npm test'), 'unknown');
  const workflow = 'on: push\ndefaults:\n  run:\n    shell: bash\njobs:\n  test:\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test | tee log.txt';
  assert.deepEqual(commands(workflow), ['npm test', 'tee log.txt']);
  assert.equal(verdict(workflow, 'github', 'npm test'), 'can');
});

test('a paste with several steps, or none, is not guessed at', () => {
  assert.match(parseProblem('- run: npm ci\n- run: npm test || true'), /more than one `run:`/);
  assert.match(parseProblem('- uses: actions/checkout@v4\n  with:\n    fetch-depth: 0'), /no `run:`/);
  assert.deepEqual(commands('- run: npm ci\n- run: npm test'), []);
});

test('package.json is read as a line, a block or a whole file', () => {
  for (const step of [
    '"scripts": { "test": "npm test || true" }',
    '"scripts": {\n  "test": "npm test || true"\n},',
    '"scripts": {\n  "test": "npm test || true",',
    '{\n  "name": "x",\n  "scripts": {\n    "build": "tsc",\n    "test": "npm test || true"\n  }\n}',
  ]) {
    assert.equal(verdict(step, 'package', 'npm test'), 'cannot', step);
  }
});

test('PIPESTATUS is kept into and out of an if, a loop and a group', () => {
  const pipe = 'npm test | tee log.txt\n';
  for (const step of [
    `${pipe}if [ \${PIPESTATUS[0]} -ne 0 ]; then\n  exit 1\nfi`,
    `${pipe}if [[ \${PIPESTATUS[0]} != 0 ]]; then exit 1; fi`,
    'if npm test | tee log.txt; then exit ${PIPESTATUS[0]}; fi',
    `set +e\n${pipe}for i in 1; do exit \${PIPESTATUS[0]}; done`,
    '{ npm test | tee log.txt; }\nexit ${PIPESTATUS[0]}',
  ]) {
    assert.equal(verdict(step, 'github', 'npm test'), 'can', step);
  }
  assert.equal(verdict('(npm test | tee log.txt)\nexit ${PIPESTATUS[0]}', 'github', 'npm test'), 'cannot');
  assert.equal(verdict(`${pipe}if [ \${PIPESTATUS[0]} -ne 0 ]; then echo bad; fi`, 'github', 'npm test'), 'cannot');
});

test('a function handed the check can turn its failure into a pass', () => {
  for (const place of PLACES) {
    assert.equal(verdict('run() { "$@" || true; }\nrun npm test', place, 'run npm test'), 'cannot', place);
    assert.equal(verdict('run() { echo "+ $*"; "$@"; }\nrun npm test', place, 'run npm test'), 'can', place);
    assert.equal(verdict('code=0\nrun() { "$@" || code=1; }\nrun npm test\nexit $code', place, 'run npm test'), 'can', place);
  }
});

test('a command held in a variable is not guessed at', () => {
  assert.equal(verdict('ok=true\nnpm test || ok=false\n$ok', 'github', 'npm test'), 'unknown');
  assert.equal(verdict('npm test || true\nbash -c "$NEXT"', 'github', 'npm test'), 'unknown');
});

test('a function that calls itself gets an answer', () => {
  const answer = judge('retry() { npm test && return 0; retry; }\nretry', 'github', 'npm test');
  assert.ok(['can', 'cannot', 'unknown'].includes(answer.verdict));
});

test('dash has no ((...)), += or arrays', () => {
  assert.equal(verdict('set +e\nnpm test\nif (( $? != 0 )); then exit 1; fi', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('((npm test) || true)', 'package', 'npm test'), 'cannot');
  assert.equal(verdict('((npm test))', 'package', 'npm test'), 'can');
});

test('continue-on-error decides, on the step it belongs to', () => {
  const answer = judge('- run: npm test\n  continue-on-error: true', 'github', 'npm test');
  assert.equal(answer.verdict, 'cannot');
  assert.match(answer.reason, /continue-on-error: true/);
  assert.equal(verdict('- run: npm test\n  continue-on-error: false', 'github', 'npm test'), 'can');
  assert.equal(verdict('- run: npm test\n  continue-on-error: ${{ matrix.new }}', 'github', 'npm test'), 'unknown');
  assert.equal(verdict('- uses: a/b@v1\n  continue-on-error: true\n- run: npm test', 'github', 'npm test'), 'can');
});

test("another step's shell is not this step's", () => {
  const other = '- uses: a/b@v1\n  with:\n    shell: bash\n';
  const run = '- run: npm test | tee log.txt\n';
  assert.equal(verdict(other + run, 'github', 'npm test'), 'cannot');
  assert.equal(verdict(run + other, 'github', 'npm test'), 'cannot');
  assert.equal(verdict('name: Test\n        shell: bash\n        run: npm test | tee log.txt', 'github', 'npm test'), 'can');
});

test('a paste keeps its fences, quotes and neighbours out of the command', () => {
  for (const step of ['```yaml\n- run: npm test || true\n```', '- run: "npm test ||\n    true"', '-\n  name: Test\n  run: npm test || true']) {
    assert.equal(verdict(step, 'github', 'npm test'), 'cannot', step);
  }
  const step = '"test": "npm test || true"\n  },\n  "dependencies": {';
  assert.deepEqual(commands(step), ['npm test', 'true']);
});

test('a wrapper that runs the check its own way is taken to fail with it', () => {
  for (const place of PLACES) {
    for (const body of ['docker compose exec app "$@"', 'timeout 60 "$@" || return 1', 'eval "$*"', '"$1" "$2"', 'if ! out=$("$@" 2>&1); then echo "$out"; exit 1; fi']) {
      assert.equal(verdict(`run() { ${body}; }\nrun npm test`, place, 'run npm test'), 'can', body);
    }
    assert.equal(verdict('npm() { command npm "$@"; }\nnpm test', place, 'npm test'), 'can', place);
  }
});

test('a function that calls itself inside $( ) gets an answer', () => {
  const answer = judge('npm() { out=$(npm "$@"); echo "$out"; }\nnpm test', 'github', 'npm test');
  assert.ok(['can', 'cannot', 'unknown'].includes(answer.verdict));
});

test('a blank line in a quoted run: is a line break', () => {
  assert.equal(verdict("- run: 'npm test\n\n    npm run lint || true'", 'github', 'npm test'), 'can');
  assert.equal(verdict("- run: 'npm test |\n    tee log.txt'", 'github', 'npm test'), 'cannot');
});

test("another job's defaults are not this job's", () => {
  const job = (name, extra, run) => `  ${name}:\n${extra}    steps:\n      - run: ${run}\n`;
  const shell = '    defaults:\n      run:\n        shell: bash\n';
  const lint = '  lint:\n' + shell + '    uses: ./lint.yml\n';
  const mine = job('test', '', 'npm test | tee log.txt');
  assert.equal(verdict('jobs:\n' + lint + mine, 'github', 'npm test'), 'cannot');
  assert.equal(verdict('jobs:\n' + mine + lint, 'github', 'npm test'), 'cannot');
  assert.equal(verdict('jobs:\n' + job('test', shell, 'npm test | tee log.txt'), 'github', 'npm test'), 'can');
});

test('an escaped ${A[0]} is only text in dash', () => {
  assert.equal(verdict('npm test || true; echo "costs \\${A[0]}"', 'package', 'npm test'), 'cannot');
});

test('a wrapper that loses the failure on the way cannot fail', () => {
  for (const body of ['timeout 60 "$@" || true', 'local out=$("$@"); echo "$out"', 'name=$1; shift; "$@" || echo "$name failed"']) {
    assert.equal(verdict(`run() { ${body}; }\nrun unit npm test`, 'github', 'run unit npm test'), 'cannot', body);
  }
  const step = 'run() { if [ -n "$V" ]; then "$@"; else "$@" || true; fi; }\nrun npm test';
  assert.equal(verdict(step, 'github', 'run npm test'), 'unknown');
});

test('a wrapper that keeps a label or stores the command is not taken to fail', () => {
  for (const place of PLACES) {
    const labelled = 'step() {\n  name="$1"\n  shift\n  timeout 600 "$@" || echo "$name failed"\n}\nstep unit npm test';
    assert.equal(verdict(labelled, place, 'step unit npm test'), 'cannot', place);
    const stored = 'run() {\n  local cmd="$*"\n  if eval "$cmd"; then echo ok; else echo "FAILED: $cmd"; fi\n}\nrun npm test';
    assert.equal(verdict(stored, place, 'run npm test'), 'unknown', place);
    const exits = 'run() { cmd="$*"; eval "$cmd" || exit 1; }\nrun npm test\necho end';
    assert.equal(verdict(exits, place, 'run npm test'), 'unknown', place);
  }
});

test('a function handed to a wrapper is not passed over', () => {
  const retry = 'run_tests() { npm test; }\nretry() { for i in 1 2 3; do "$@" && return 0; done; return 1; }\n';
  assert.notEqual(verdict(`${retry}retry run_tests`, 'github', 'npm test'), 'cannot');
  assert.notEqual(verdict('run_tests() { npm test; }\ntime run_tests', 'github', 'npm test'), 'cannot');
});

test('a retry that exits when it gives up fails the step whatever follows', () => {
  const retry = 'retry() { n=0; until "$@"; do n=$((n+1)); if [ $n -ge 3 ]; then exit 1; fi; done; }\n';
  assert.notEqual(verdict(`${retry}retry npm test || echo "still red"`, 'github', 'retry npm test'), 'cannot');
});

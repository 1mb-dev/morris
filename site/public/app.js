import { commands, judge, parseProblem } from './check.js';

const stepInput = document.getElementById('step');
const checkSelect = document.getElementById('check');
const verdictBox = document.getElementById('verdict');
const placesFieldset = document.getElementById('places');
const placeInputs = [...document.querySelectorAll('input[name="place"]')];

const NON_CHECK = new Set([
  'tee', 'echo', 'printf', 'cat', 'true', 'false', ':', 'set', 'export',
  'cd', 'pwd', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'chmod', 'chown', 'ln',
  'sort', 'uniq', 'cut', 'tr', 'head', 'tail', 'sed', 'awk', 'xargs',
  'curl', 'wget', 'sleep', 'wait', 'env', 'sudo',
]);
const TEST_TOOLS = new Set([
  'pytest', 'py.test', 'jest', 'vitest', 'mocha', 'rspec', 'phpunit', 'ctest',
  'prove', 'bats', 'tox', 'nox', 'eslint', 'stylelint', 'tsc', 'mypy',
  'flake8', 'ruff', 'shellcheck', 'rubocop',
]);
const TEST_WORDS = /\b(test|tests|spec|specs|lint|check|typecheck|tsc|eslint|pytest|jest|vitest|mocha|rspec|phpunit|ctest|tox|nox|mypy|flake8|ruff|shellcheck|rubocop|stylelint|unittest)\b/i;

let currentCommands = [];
let chosenCommand = null;
let lastAnswerKey = '';

function stripQuotes(text) {
  return text.replace(/^["']|["']$/g, '');
}

function firstWord(command) {
  const raw = command.trim().split(/\s+/)[0] || '';
  return stripQuotes(raw.split('/').pop() || '').toLowerCase();
}

function scoreCommand(command) {
  const text = command.trim();
  if (!text) return 0;
  const base = firstWord(command);
  if (NON_CHECK.has(base)) return -10;

  const words = text.split(/\s+/).map((part) => stripQuotes(part).toLowerCase());
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(base)) {
    const sub = words.slice(1).find((part) => part && !part.startsWith('-')) || '';
    if (['test', 't', 'tst', 'start', 'run', 'run-script'].includes(sub)) {
      return 8 + (/\b(test|spec|lint|check)\b/i.test(text) ? 2 : 0);
    }
    if (sub && !['install', 'i', 'add', 'remove', 'ci', 'audit', 'init', 'publish', 'version', 'pack', 'exec'].includes(sub)) {
      return 3;
    }
    return 0;
  }
  if (['bash', 'sh', 'dash', 'zsh'].includes(base)) {
    return TEST_WORDS.test(text) ? 2 : 0;
  }
  if (base === 'node' && /\s--test\b/.test(text)) return 10;
  if (TEST_TOOLS.has(base)) return 10;
  if (['go', 'cargo', 'dotnet', 'mvn', 'gradle', 'make', 'ninja', 'bazel', 'deno', 'flutter', 'swift', 'mix', 'stack', 'cabal'].includes(base)) {
    if (/\b(test|check|lint|spec|build|vet)\b/i.test(text)) {
      return ['go', 'cargo', 'dotnet', 'mvn', 'gradle'].includes(base) ? 9 : 5;
    }
  }
  let score = TEST_WORDS.test(text) ? 5 : 0;
  if (/[./_-](test|spec)s?\.(sh|py|js|ts|rb|go|php)$/i.test(text)) score += 6;
  if (/\b(test|spec|check|lint)\b/i.test(base)) score += 4;
  return score;
}

function pickLikeliest(list) {
  let best = null;
  let bestScore = 0;
  for (const command of list) {
    const score = scoreCommand(command);
    if (score > bestScore) {
      best = command;
      bestScore = score;
    }
  }
  return best;
}

function isPackageScriptCheck(command) {
  const words = command.trim().split(/\s+/).map((part) => stripQuotes(part).toLowerCase());
  const base = firstWord(command);
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(base)) return false;
  const sub = words.slice(1).find((part) => part && !part.startsWith('-')) || '';
  if (!sub) return false;
  if (base === 'npm') {
    return ['run', 'run-script', 'test', 't', 'start', 'stop', 'restart'].includes(sub);
  }
  if (base === 'bun' && sub === 'test') return false; // Bun's own runner, not the script
  return !['install', 'add', 'remove', 'ci', 'why', 'info', 'config', 'workspace'].includes(sub);
}

function restsLine(command) {
  const base = `This rests on what \`${command}\` does. To be sure, break a test on purpose and run the step.`;
  if (isPackageScriptCheck(command)) {
    return `This rests on what \`${command}\` does. Pick "package.json script" below, then paste that script over the step. To be sure, break a test on purpose and run the step.`;
  }
  return base;
}

function setTextWithCode(element, text) {
  element.replaceChildren();
  const parts = String(text).split('`');
  if (parts.length % 2 === 1) {
    parts.forEach((part, index) => {
      if (!part) return;
      if (index % 2 === 1) {
        const code = document.createElement('code');
        code.textContent = part;
        if (part === 'set -o pipefail') code.className = 'nb';
        element.append(code);
      } else {
        element.append(document.createTextNode(part));
      }
    });
    return;
  }
  element.textContent = String(text);
}

function appendLine(parent, text) {
  const p = document.createElement('p');
  setTextWithCode(p, text);
  parent.append(p);
}

function showState({ verdict = null, verdictKey = '', reason = '', rests = '', next = '' }) {
  const key = JSON.stringify([verdict, verdictKey, reason, rests, next]);
  if (key === lastAnswerKey) return;
  lastAnswerKey = key;

  verdictBox.replaceChildren();
  if (verdict) {
    const big = document.createElement('b');
    big.className = 'w';
    big.textContent = verdict;
    verdictBox.append(big);
    if (reason) appendLine(verdictBox, reason);
    if (rests) appendLine(verdictBox, rests);
  } else {
    const ask = document.createElement('b');
    ask.className = 'w ask';
    ask.textContent = next;
    verdictBox.append(ask);
  }
}

function nextInstruction(step, list) {
  if (step.trim() === '') return 'Paste the step that runs your tests.';
  if (list.length === 0) return 'No command found. Add the step that runs your tests.';
  return 'Pick the check from the commands found.';
}

function populateCheckOptions(list, selected) {
  checkSelect.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = list.length ? 'Pick a check' : 'No commands found';
  checkSelect.append(placeholder);
  for (const command of list) {
    const option = document.createElement('option');
    option.value = command;
    option.textContent = command;
    checkSelect.append(option);
  }
  checkSelect.disabled = list.length === 0;
  checkSelect.value = selected && list.includes(selected) ? selected : '';
}

function renderAnswer() {
  const step = stepInput.value;
  const place = placeInputs.find((input) => input.checked)?.value || 'github';
  const problem = parseProblem(step);

  if (problem) {
    const tooDeep = problem.includes('nesting is too deep');
    showState({
      verdict: "Can't tell.",
      verdictKey: 'unknown',
      reason: tooDeep
        ? 'The step is nested too deeply to check.'
        : `The shell can't parse the step: ${problem}.`,
    });
    return;
  }

  if (!chosenCommand) {
    showState({ next: nextInstruction(step, currentCommands) });
    return;
  }

  let answer;
  try {
    answer = judge(step, place, chosenCommand);
  } catch {
    showState({ next: nextInstruction(step, currentCommands) });
    return;
  }

  if (answer.verdict === 'can') {
    showState({
      verdict: 'Can go red.',
      verdictKey: 'can',
      reason: answer.reason,
      rests: restsLine(chosenCommand),
    });
  } else if (answer.verdict === 'cannot') {
    showState({
      verdict: "Can't go red.",
      verdictKey: 'cannot',
      reason: answer.reason,
    });
  } else {
    showState({
      verdict: "Can't tell.",
      verdictKey: 'unknown',
      reason: answer.reason,
    });
  }
}

function updateFromStep() {
  currentCommands = commands(stepInput.value);
  if (!chosenCommand || !currentCommands.includes(chosenCommand)) {
    chosenCommand = pickLikeliest(currentCommands);
  }
  populateCheckOptions(currentCommands, chosenCommand);
  renderAnswer();
}

stepInput.readOnly = false;
if (placesFieldset) placesFieldset.disabled = false;

stepInput.addEventListener('input', updateFromStep);
for (const input of placeInputs) {
  input.addEventListener('change', renderAnswer);
}
checkSelect.addEventListener('change', () => {
  chosenCommand = checkSelect.value || null;
  renderAnswer();
});

populateCheckOptions([], null);
updateFromStep();

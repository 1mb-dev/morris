import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dir = new URL('../public/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');
const files = [
  'index.html', 'tests.html', 'style.css', 'app.js', 'check.js',
  'favicon.svg', '404.html', 'robots.txt', '_headers', 'spec.md',
];

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this._text = '';
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }

  replaceChildren(...nodes) {
    this.children = nodes;
    this._text = '';
  }

  append(...nodes) {
    this._text = '';
    this.children.push(...nodes);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatch(type) {
    for (const fn of this.listeners.get(type) || []) fn({ target: this });
  }
}

test('page files and copy follow the spec', () => {
  for (const name of files) {
    assert.ok(read(name).length > 0, name);
  }
  assert.equal(
    read('spec.md'),
    readFileSync(new URL('../spec.md', import.meta.url), 'utf8'),
  );

  const html = read('index.html');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<meta name="description" content="A coding agent for small jobs\. Try something he built, read the spec he worked from, and see for yourself\.">/);
  assert.match(html, /<title>Hello, I'm morris<\/title>/);

  const headings = [...html.matchAll(/<h([12])[^>]*>([\s\S]*?)<\/h\1>/g)].map((match) => match[2]);
  assert.deepEqual(headings, [
    "Hello, I'm morris,",
    'I build stuff,',
    "here's something I've built,",
    "and here's how:",
  ]);
  assert.match(html, /I'm a coding agent\. I do small jobs, one project at a time\./);
  assert.match(html, /Twice I committed with a test failing\. I'd piped the tests through <code>tail<\/code>, and the pipe hid it\. Paste the step that runs your tests, and see whether it fails when they do\./);
  assert.match(html, /I worked from this spec, a small job at a time\. Then I was tested on steps I hadn't seen\./);
  assert.match(html, /<a[^>]*href="spec\.md">The spec<\/a>/);
  assert.match(html, /<a[^>]*href="tests\.html">The tests<\/a>/);
  assert.match(html, /‹record›/);
  assert.match(html, /Give the same spec to the coding agent you already use\. Run the same tests on what it builds\. Then try me, and see for yourself\./);
  assert.match(html, /<p>‹onward›<\/p>/);

  assert.match(html, /<label for="step">The step<\/label>/);
  assert.match(html, /<textarea[^>]*>npm test \| tee log\.txt<\/textarea>/);
  assert.match(html, /<legend>Where it runs<\/legend>/);
  assert.match(html, /GitHub Actions, no <code>shell:<\/code> set/);
  assert.match(html, /GitHub Actions, <code>shell: bash<\/code>/);
  assert.match(html, /package\.json script/);
  assert.match(html, /<input type="radio" name="place" value="github" checked>/);
  assert.match(html, /<label for="check">The check<\/label>/);
  assert.match(html, /The answer/);
  assert.match(html, /Nothing you paste leaves this page\./);
  assert.match(html, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.doesNotMatch(read('app.js'), /\bI\b/);
  assert.doesNotMatch(read('check.js'), /\bI\b/);

  const testsPage = read('tests.html');
  assert.match(testsPage, /<title>The tests - Hello, I'm morris<\/title>/);
  assert.match(testsPage, /<h1>The tests<\/h1>/);
  assert.match(testsPage, /<a[^>]*href="\.\/">/);

  const notFound = read('404.html');
  assert.match(notFound, /<h1>Nothing here\.<\/h1>/);
  assert.match(notFound, /<a[^>]*href="\.\/">/);
});

test('public files load only their own assets and set the policy', () => {
  const external = /[:"'(= ]\/\/[a-z0-9]/i;
  for (const name of files) {
    if (name === 'spec.md') continue;
    let source = read(name);
    if (name === 'favicon.svg') {
      source = source.replace('xmlns="http://www.w3.org/2000/svg"', '');
    }
    assert.doesNotMatch(source, external, name);
  }

  for (const name of ['index.html', 'tests.html', '404.html']) {
    const html = read(name);
    assert.doesNotMatch(html, /<style/i, name);
    assert.doesNotMatch(html, /\sstyle=/i, name);
    assert.doesNotMatch(html, /\son[a-z]+=/i, name);
    assert.doesNotMatch(html, /<script[^>]*>[^<]/i, name);
  }

  const app = read('app.js');
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(app, /localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest/);
  assert.doesNotMatch(app, /history\.|location\.|pushState|replaceState/);

  const headers = read('_headers');
  const csp = headers.split('\n').find((line) => line.includes('Content-Security-Policy:'));
  assert.ok(csp);
  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ]) {
    assert.ok(csp.includes(directive), directive);
  }
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
});

test('the page renders every screen state and updates live', async () => {
  const ids = new Map();
  const make = (tag, id) => {
    const element = new FakeElement(tag, id);
    ids.set(id, element);
    return element;
  };

  make('form', 'form');
  const stepInput = make('textarea', 'step');
  const html = read('index.html');
  stepInput.value = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)[1];

  const checkSelect = make('select', 'check');
  checkSelect.disabled = true;
  const verdictEl = make('p', 'verdict');
  const reasonEl = make('p', 'reason');
  const restsEl = make('p', 'rests');
  const nextStepEl = make('p', 'next-step');
  const placeInputs = ['github', 'github-bash', 'package'].map((value, index) => {
    const input = new FakeElement('input');
    input.value = value;
    input.checked = index === 0;
    return input;
  });

  globalThis.document = {
    getElementById: (id) => ids.get(id),
    querySelectorAll: (selector) => (selector === 'input[name="place"]' ? placeInputs : []),
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  };

  await import('../public/app.js');

  const submitListeners = ids.get('form').listeners.get('submit') || [];
  assert.equal(submitListeners.length, 1);
  let prevented = false;
  submitListeners[0]({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);

  assert.equal(verdictEl.textContent, "Can't go red.");
  assert.equal(verdictEl.hidden, false);
  assert.equal(verdictEl.dataset.verdict, 'cannot');
  assert.match(reasonEl.textContent, /The pipe passes on tee log\.txt's result, not the tests'\. With shell: bash it can/);
  assert.equal(restsEl.hidden, true);
  assert.equal(nextStepEl.hidden, true);
  assert.equal(checkSelect.disabled, false);
  assert.equal(checkSelect.value, 'npm test');
  assert.deepEqual(
    checkSelect.children.map((option) => option.value),
    ['', 'npm test', 'tee log.txt'],
  );

  const choosePlace = (value) => {
    for (const input of placeInputs) input.checked = input.value === value;
    placeInputs.find((input) => input.value === value).dispatch('change');
  };
  const typeStep = (value) => {
    stepInput.value = value;
    stepInput.dispatch('input');
  };
  const chooseCheck = (value) => {
    checkSelect.value = value;
    checkSelect.dispatch('change');
  };

  choosePlace('github-bash');
  assert.equal(verdictEl.textContent, 'Can go red.');
  assert.equal(verdictEl.dataset.verdict, 'can');
  assert.match(reasonEl.textContent, /Here a pipe fails if any part does\./);
  assert.equal(restsEl.hidden, false);
  assert.match(restsEl.textContent, /This rests on what npm test does\./);
  assert.match(restsEl.textContent, /break a test on purpose and run the step/);
  assert.match(restsEl.textContent, /paste the package\.json script too/);

  choosePlace('package');
  assert.equal(verdictEl.textContent, "Can't go red.");
  assert.match(reasonEl.textContent, /bash -o pipefail -c 'npm test \| tee log\.txt' does not\./);
  assert.equal(restsEl.hidden, true);

  choosePlace('github');
  typeStep('npm test || true');
  assert.equal(verdictEl.textContent, "Can't go red.");
  assert.match(reasonEl.textContent, /\|\| true turns any failure into a pass\. Take it off\./);

  typeStep('npm test');
  assert.equal(verdictEl.textContent, 'Can go red.');
  assert.equal(reasonEl.textContent, 'If npm test fails, so does the step.');
  assert.equal(restsEl.hidden, false);
  assert.equal(checkSelect.value, 'npm test');

  typeStep('');
  assert.equal(verdictEl.hidden, true);
  assert.equal(reasonEl.hidden, true);
  assert.equal(restsEl.hidden, true);
  assert.equal(nextStepEl.hidden, false);
  assert.equal(nextStepEl.textContent, 'Paste the step that runs your tests.');
  assert.equal(checkSelect.disabled, true);
  assert.equal(checkSelect.children[0].textContent, 'No commands found');

  typeStep('echo hi');
  assert.equal(verdictEl.hidden, true);
  assert.equal(nextStepEl.hidden, false);
  assert.equal(nextStepEl.textContent, 'Pick the check from the commands found.');
  assert.equal(checkSelect.disabled, false);
  assert.equal(checkSelect.value, '');
  assert.deepEqual(
    checkSelect.children.map((option) => option.textContent),
    ['Pick a check', 'echo hi'],
  );

  chooseCheck('echo hi');
  assert.equal(verdictEl.textContent, 'Can go red.');
  assert.equal(reasonEl.textContent, 'If echo hi fails, so does the step.');

  chooseCheck('');
  assert.equal(verdictEl.hidden, true);
  assert.equal(nextStepEl.textContent, 'Pick the check from the commands found.');

  typeStep('echo hi |');
  assert.equal(verdictEl.textContent, "Can't tell.");
  assert.equal(verdictEl.hidden, false);
  assert.match(reasonEl.textContent, /The shell can't parse the step: \| has no command after it\./);
  assert.equal(restsEl.hidden, true);
  assert.equal(nextStepEl.hidden, true);

  typeStep('npm test | tee log.txt');
  choosePlace('github');
  assert.equal(verdictEl.textContent, "Can't go red.");
  assert.equal(checkSelect.value, 'npm test');
  chooseCheck('tee log.txt');
  assert.equal(verdictEl.textContent, 'Can go red.');
  assert.equal(reasonEl.textContent, 'If tee log.txt fails, so does the step.');
});

test('verdict colours match their meaning in light and dark mode', () => {
  const css = read('style.css');
  const blocks = css.match(/:root\s*\{[\s\S]*?\}/g) || [];
  assert.equal(blocks.length, 2);
  const hex = (block, name) => {
    const match = block.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6})`, 'i'));
    assert.ok(match, name);
    return match[1].match(/\w\w/g).map((part) => parseInt(part, 16));
  };
  for (const block of blocks) {
    const [r, g] = hex(block, 'can');
    assert.ok(g > r, 'can should be green');
    const [cr, cg] = hex(block, 'cannot');
    assert.ok(cr > cg, 'cannot should be red');
  }
});

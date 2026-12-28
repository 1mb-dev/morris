import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const dir = new URL('../public/', import.meta.url);
const designDir = new URL('../design/', import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), 'utf8');
const readDesign = (name) => readFileSync(new URL(name, designDir), 'utf8');
const files = [
  'index.html', 'style.css', '404.css', 'app.js', 'check.js',
  'favicon.svg', 'favicon-32.png', 'apple-touch-icon.png',
  'rota.png', 'share.png', 'him-ink.svg',
  'Besley-wght.ttf', 'inter-latin.woff2', 'OFL-Besley.txt', 'OFL-Inter.txt',
  '404.html', 'robots.txt', '_headers', 'spec.md',
];
const designAssets = [
  'favicon.svg', 'favicon-32.png', 'apple-touch-icon.png',
  'rota.png', 'share.png', 'Besley-wght.ttf', 'inter-latin.woff2',
  'OFL-Besley.txt', 'OFL-Inter.txt',
];

function visibleText(html) {
  const body = html.slice(html.indexOf('</head>') + 7);
  return body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

test('page files and copy follow the drawing', () => {
  for (const name of files) {
    assert.ok(readFileSync(new URL(name, dir)).length > 0, name);
  }
  for (const name of designAssets) {
    assert.deepEqual(
      readFileSync(new URL(name, dir)),
      readFileSync(new URL(name, designDir)),
      name,
    );
  }
  assert.equal(existsSync(new URL('tests.html', dir)), false);
  assert.equal(
    read('spec.md'),
    readFileSync(new URL('../spec.md', import.meta.url), 'utf8'),
  );

  const html = read('index.html');
  const drawing = readDesign('page.html');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(html, /<meta name="description" content="A coding agent for small jobs, on a Mac\. See how a pipe got him to commit with a test failing, and check whether your own test step can fail\.">/);
  assert.match(html, /<title>morris: a coding agent for small jobs<\/title>/);
  assert.match(html, /<link rel="stylesheet" href="\/style\.css">/);
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.equal(visibleText(html), visibleText(drawing));

  assert.match(html, /<label for="step">Paste the step that runs your tests, and see whether it fails when they do\.<\/label>/);
  assert.match(html, /<textarea id="step" readonly spellcheck="false" autocapitalize="off">npm test \| tee log\.txt<\/textarea>/);
  assert.match(html, /<legend>Where it runs<\/legend>/);
  assert.match(html, /GitHub Actions, no <code>shell:<\/code> set/);
  assert.match(html, /GitHub Actions, <code>shell: bash<\/code>/);
  assert.match(html, /package\.json script/);
  assert.match(html, /<input type="radio" name="place" value="github" checked>/);
  assert.match(html, /<input type="radio" name="place" value="github-bash">/);
  assert.match(html, /<input type="radio" name="place" value="package">/);
  assert.match(html, /<label for="check">The check<\/label>/);
  assert.match(html, /<div class="verdict" id="verdict" role="status" aria-live="polite" aria-atomic="true"><b class="w">Can't go red\.<\/b><p>The pipe passes on <code>tee log\.txt<\/code>'s result, not the tests'\. With <code>shell: bash<\/code> it can; or put <code class="nb">set -o pipefail<\/code> before it\.<\/p><\/div>/);
  assert.match(html, /<option>npm test<\/option><option>tee log\.txt<\/option>/);
  assert.match(html, /The checker needs JavaScript\. This is its answer for the example\./);
  assert.match(html, /Nothing you paste leaves this page\./);
  assert.doesNotMatch(html, /tests\.html/);
  assert.doesNotMatch(html, /<code>set -o pipefail<\/code>/);
  assert.doesNotMatch(read('app.js'), /\bI\b/);
  assert.doesNotMatch(read('check.js'), /\bI\b/);

  const notFound = read('404.html');
  assert.equal(visibleText(notFound), visibleText(readDesign('404.html')));
  assert.match(notFound, /<title>Nothing here\. morris<\/title>/);
  assert.match(notFound, /<h1>Nothing here\.<\/h1>/);
  assert.match(notFound, /<a href="\/">Go to the page<\/a>/);
  assert.match(notFound, /<link rel="stylesheet" href="\/404\.css">/);
});

test('public files load only their own assets and set the policy', () => {
  const external = /[:"'(= ]\/\/[a-z0-9]/i;
  for (const name of files) {
    if (name === 'spec.md' || name.startsWith('OFL-') || /\.(ttf|woff2|png)$/.test(name)) continue;
    const source = read(name);
    if (name === 'favicon.svg' || name === 'him-ink.svg') {
      const stripped = source.replace('xmlns="http://www.w3.org/2000/svg"', '');
      assert.doesNotMatch(stripped, external, name);
      continue;
    }
    if (name === 'index.html' || name === '404.html') {
      for (const match of source.matchAll(/<(?:script|img)\b[^>]*\bsrc="([^"]*)"/gi)) {
        assert.doesNotMatch(match[1], /^(?:[a-z]+:)?\/\//i, `${name}: ${match[1]}`);
      }
      for (const match of source.matchAll(/<link\b[^>]*>/gi)) {
        const tag = match[0];
        if (/rel="canonical"/i.test(tag)) continue;
        const href = tag.match(/\bhref="([^"]*)"/i)?.[1] || '';
        assert.doesNotMatch(href, /^(?:[a-z]+:)?\/\//i, `${name}: ${tag}`);
      }
      for (const line of source.split('\n')) {
        const withoutText = line
          .replace(/href="https:\/\/[^"]*"/g, '')
          .replace(/content="https:\/\/[^"]*"/g, '')
          .replace(/https:\/\/[^\s"]*/g, '');
        assert.doesNotMatch(withoutText, external, `${name}: ${line}`);
      }
      continue;
    }
    // Cloudflare adds its analytics script to the pages it serves; no other site is allowed.
    const own = name === '_headers' ? source.replace('https://static.cloudflareinsights.com;', ';') : source;
    assert.doesNotMatch(own, external, name);
  }

  for (const name of ['index.html', '404.html']) {
    const html = read(name);
    assert.doesNotMatch(html, /<style/i, name);
    assert.doesNotMatch(html, /\sstyle=/i, name);
    assert.doesNotMatch(html, /\son[a-z]+=/i, name);
    assert.doesNotMatch(html, /<script[^>]*>[^<]/i, name);
    assert.doesNotMatch(html, /\sdata:/i, name);
  }

  for (const cssName of ['style.css', '404.css']) {
    const css = read(cssName);
    assert.doesNotMatch(css, /@import/, cssName);
    assert.doesNotMatch(css, /url\(["']?(?:https?:)?\/\//i, cssName);
    assert.doesNotMatch(css, /url\(["']?data:/i, cssName);
  }
  const css = read('style.css');
  assert.doesNotMatch(css, /url\(["']?(?:https?:)?\/\//i);
  assert.doesNotMatch(css, /url\(["']?data:/i);
  assert.match(css, /@font-face\{font-family:Besley;src:url\(Besley-wght\.ttf\)/);
  assert.match(css, /@font-face\{font-family:Inter;src:url\(inter-latin\.woff2\)/);
  assert.match(css, /@media print\{/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)/);
  assert.match(css, /\.over:hover span/);
  assert.match(css, /:focus-visible/);

  const app = read('app.js');
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML/);
  for (const name of ['app.js', 'check.js']) {
    assert.doesNotMatch(read(name), /localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource/, name);
  }
  assert.doesNotMatch(app, /history\.|location\.|pushState|replaceState/);

  const headers = read('_headers');
  const csp = headers.split('\n').filter((line) => line.includes('Content-Security-Policy:'));
  assert.deepEqual(csp, ['  Content-Security-Policy: ' + [
    "default-src 'self'",
    "script-src 'self' 'nonce-cloudflare' https://static.cloudflareinsights.com",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')]);
  assert.match(headers, /^  Referrer-Policy: same-origin$/m);
  assert.doesNotMatch(headers, /no-transform/);
});

test('the page renders every screen state and updates live', async () => {
  const ids = new Map();
  const make = (tag, id) => {
    const element = new FakeElement(tag, id);
    ids.set(id, element);
    return element;
  };

  const stepInput = make('textarea', 'step');
  const html = read('index.html');
  stepInput.value = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)[1];
  stepInput.readOnly = true;

  const checkSelect = make('select', 'check');
  checkSelect.disabled = true;
  const verdictBox = make('div', 'verdict');
  const placesFieldset = make('fieldset', 'places');
  placesFieldset.disabled = true;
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

  assert.equal(stepInput.readOnly, false);
  assert.equal(placesFieldset.disabled, false);

  const big = () => verdictBox.children[0];
  const paragraphs = () => verdictBox.children.slice(1);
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

  assert.equal(big().textContent, "Can't go red.");
  assert.equal(big().className, 'w');
  assert.deepEqual(paragraphs().map((p) => p.textContent), [
    "The pipe passes on tee log.txt's result, not the tests'. With shell: bash it can; or put set -o pipefail before it.",
  ]);
  const phrase = paragraphs()[0].children.find((child) => child.textContent === 'set -o pipefail');
  assert.equal(phrase.className, 'nb');
  assert.equal(checkSelect.disabled, false);
  assert.equal(checkSelect.value, 'npm test');
  assert.deepEqual(
    checkSelect.children.map((option) => option.value),
    ['', 'npm test', 'tee log.txt'],
  );

  choosePlace('github-bash');
  assert.equal(big().textContent, 'Can go red.');
  assert.equal(paragraphs()[0].textContent, 'Here a pipe fails if any part does.');
  assert.equal(paragraphs().length, 2);
  assert.match(paragraphs()[1].textContent, /This rests on what npm test does\. Pick "package\.json script" below, then paste that script over the step\./);
  assert.match(paragraphs()[1].textContent, /break a test on purpose and run the step\.$/);

  choosePlace('package');
  assert.equal(big().textContent, "Can't go red.");
  assert.match(paragraphs()[0].textContent, /bash -o pipefail -c 'npm test \| tee log\.txt' does not\./);
  assert.equal(paragraphs().length, 1);

  choosePlace('github');
  typeStep('npm test || true');
  assert.equal(big().textContent, "Can't go red.");
  assert.match(paragraphs()[0].textContent, /\|\| true turns any failure into a pass\. Take it off\./);

  typeStep('npm test');
  assert.equal(big().textContent, 'Can go red.');
  assert.equal(paragraphs()[0].textContent, 'If npm test fails, so does the step.');
  assert.equal(paragraphs().length, 2);
  assert.equal(checkSelect.value, 'npm test');

  typeStep('bun run test');
  assert.match(paragraphs()[1].textContent, /Pick "package\.json script"/);
  typeStep('bun test');
  assert.equal(
    paragraphs()[1].textContent,
    'This rests on what bun test does. To be sure, break a test on purpose and run the step.',
  );

  typeStep('npm test | grep fail');
  assert.equal(big().textContent, "Can't tell.");
  assert.equal(
    paragraphs()[0].textContent,
    'Whether grep fail succeeds is not in the paste, and it decides whether the step fails.',
  );

  typeStep('');
  assert.equal(big().className, 'w ask');
  assert.equal(big().textContent, 'Paste the step that runs your tests.');
  assert.equal(paragraphs().length, 0);
  assert.equal(checkSelect.disabled, true);
  assert.equal(checkSelect.children[0].textContent, 'No commands found');

  typeStep('# npm test');
  assert.equal(big().className, 'w ask');
  assert.equal(big().textContent, 'No command found. Add the step that runs your tests.');
  assert.equal(checkSelect.disabled, true);
  assert.equal(checkSelect.children[0].textContent, 'No commands found');

  typeStep('cd app && ./go.sh');
  assert.equal(big().className, 'w ask');
  assert.equal(big().textContent, 'Pick the check from the commands found.');
  assert.equal(checkSelect.disabled, false);
  assert.equal(checkSelect.value, '');
  assert.deepEqual(
    checkSelect.children.map((option) => option.textContent),
    ['Pick a check', 'cd app', './go.sh'],
  );

  typeStep('echo hi');
  assert.equal(big().className, 'w ask');
  assert.equal(big().textContent, 'Pick the check from the commands found.');
  assert.equal(checkSelect.disabled, false);
  assert.equal(checkSelect.value, '');
  assert.deepEqual(
    checkSelect.children.map((option) => option.textContent),
    ['Pick a check', 'echo hi'],
  );

  chooseCheck('echo hi');
  assert.equal(big().textContent, 'Can go red.');
  assert.equal(paragraphs()[0].textContent, 'If echo hi fails, so does the step.');

  chooseCheck('');
  assert.equal(big().className, 'w ask');
  assert.equal(big().textContent, 'Pick the check from the commands found.');

  typeStep('npm test "');
  assert.equal(big().textContent, "Can't tell.");
  assert.equal(paragraphs()[0].textContent, "The shell can't parse the step: double quote is not closed.");
  assert.equal(paragraphs().length, 1);

  typeStep('echo hi |');
  assert.equal(big().textContent, "Can't tell.");
  assert.match(paragraphs()[0].textContent, /The shell can't parse the step: \| has no command after it\./);

  typeStep('npm test | tee log.txt');
  choosePlace('github');
  assert.equal(big().textContent, "Can't go red.");
  assert.equal(checkSelect.value, 'npm test');
  chooseCheck('tee log.txt');
  assert.equal(big().textContent, 'Can go red.');
  assert.equal(paragraphs()[0].textContent, 'If tee log.txt fails, so does the step.');
});

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.value = '';
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.className = '';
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

test('palette and verdict colours match their meaning in light and dark mode', () => {
  const css = read('style.css');
  const blocks = (css.match(/:root\s*\{[\s\S]*?\}/g) || [])
    .filter((block) => /--red:/.test(block));
  assert.equal(blocks.length, 2);
  const hex = (block, name) => {
    const match = block.match(new RegExp(`--${name}:\\s*#([0-9a-f]{6})`, 'i'));
    assert.ok(match, name);
    return match[1].match(/\w\w/g).map((part) => parseInt(part, 16));
  };
  for (const block of blocks) {
    for (const name of ['desk', 'dye', 'bare', 'bare2', 'ink', 'red', 'deskink']) {
      assert.ok(hex(block, name), name);
    }
    const [r, g] = hex(block, 'red');
    assert.ok(r > g, 'red should be red in both modes');
  }
  assert.match(css, /\.f\{color:var\(--red\)\}/);
});

test('words show before the typefaces arrive', () => {
  for (const file of ['style.css', '404.css']) {
    const faces = read(file).match(/@font-face\s*\{[^}]*\}/g);
    assert.ok(faces.length);
    for (const face of faces) assert.match(face, /font-display:\s*swap/);
  }
});

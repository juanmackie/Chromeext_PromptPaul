#!/usr/bin/env node
/**
 * @fileoverview Differential fuzzer for incremental streaming Markdown rendering.
 *
 * Renders a Markdown document through the real marked + DOMPurify pipeline twice in Chromium:
 * once through the full terminal renderer (`renderMarkdownInto`), and once through the
 * incremental streaming renderer (`renderStreamingMarkdownDelta`) followed by the terminal
 * reuse path (`canReuseStreamedMarkdownDom` + `finalizeStreamedMarkdownDom`, falling back to
 * the full renderer when reuse is refused). Any document where reuse is allowed but the final
 * DOM differs from the full render is reported as a correctness failure.
 *
 * Usage: node scripts/fuzz-stream-markdown.js [--cases N] [--seed N] [--no-pairs] [--verbose]
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('@playwright/test');
const repoRoot = path.resolve(__dirname, '..');

const DEFAULT_CASES = 2000;
const DEFAULT_SEED = 0x109109;

function parseArgs(argv) {
  const options = {
    cases: DEFAULT_CASES,
    seed: DEFAULT_SEED,
    verbose: false,
    batchSize: 150,
    pairs: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--cases') options.cases = Number(argv[++index]);
    else if (arg === '--seed') options.seed = Number(argv[++index]);
    else if (arg === '--batch') options.batchSize = Number(argv[++index]);
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--no-pairs') options.pairs = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.cases) || options.cases < 0) throw new Error('Invalid --cases');
  if (!Number.isInteger(options.seed)) throw new Error('Invalid --seed');
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1)
    throw new Error('Invalid --batch');
  return options;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const STRUCTURED_FIXTURES = [
  ['plain prose', 'First paragraph.\n\nSecond paragraph with **bold** and *emphasis*.\n'],
  ['atx and setext headings', '# Title\n\nPara\n\nSetext one\n===\n\nSetext two\n---\n\nTail\n'],
  ['tight and loose lists', '- one\n- two\n\n1. alpha\n2. beta\n\n- loose one\n\n- loose two\n'],
  [
    'nested lists and continuation',
    '- outer\n  - inner\n    - deep\n  - inner two\n- outer two\n\n  continued\n',
  ],
  [
    'ordered markers and starts',
    '1. first\n2. second\n\n3) third\n4) fourth\n\n7. seven\n8. eight\n',
  ],
  ['blockquotes nested', '> quote\n>\n> second line\n> > nested\n> > more\n\n> > > deep\n'],
  ['lazy blockquote continuation', '> first line\nlazy continuation\n\n> second quote\n'],
  [
    'fenced code backtick and tilde',
    'Intro\n\n```js\nconst a = "<div>";\n\n// blank line inside\n```\n\n~~~text\nplain\n~~~\n',
  ],
  [
    'fence with blank lines and html',
    '```html\n<div>\n\n  <span>inside</span>\n</div>\n```\n\nAfter\n',
  ],
  [
    'indented code block',
    'Para\n\n    code line one\n    code line two\n\n    code after blank\n\nAfter\n',
  ],
  ['gfm table', 'Before\n\n| left | right |\n| :--- | ---: |\n| a | b |\n| c | d |\n\nAfter\n'],
  ['table without leading pipe', 'Head1 | Head2\n--- | ---\na | b\nc | d\n\nAfter\n'],
  [
    'reference defs top and bottom',
    'See [docs][d] and [other].\n\n[d]: https://example.com/docs "Title"\n[other]: <https://example.com/other>\n',
  ],
  [
    'reference def in blockquote/list',
    'See [x].\n\n> [x]: https://example.com/x\n\n- [y]: https://example.com/y\n',
  ],
  [
    'footnote syntax',
    'Text with a footnote[^1] and [^note].\n\n[^1]: Footnote body.\n[^note]: Another body\n    continued.\n',
  ],
  ['footnote multi-paragraph', 'A[^a]\n\n[^a]: first paragraph\n\n    second paragraph\n\nAfter\n'],
  ['html blocks spanning blank lines', '<div>\n\n**bold**\n\n</div>\n\nAfter\n'],
  [
    'html pre script style comment',
    '<pre>\n\ntext\n\n</pre>\n\n<!-- comment\n\nstill comment -->\n\n<script>\n\nlet x = 1;\n\n</script>\n',
  ],
  [
    'html details table',
    '<details>\n<summary>More</summary>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n</details>\n',
  ],
  [
    'raw inline html',
    'A <span class="x">span across</span> paragraph.\n\n<b>bold</b> and <i>italic</i> and <br> breaks.\n',
  ],
  [
    'unbalanced inline html across blocks',
    '<span>open first paragraph\n\nsecond paragraph close</span>\n',
  ],
  [
    'crlf and unicode',
    'First line\r\n\r\nSecond with café, 日本語, 😀 emoji, e\u0301 combining.\r\n\r\n> quote 😀\r\n\r\n```js\r\nconst x = "😀";\r\n```\r\n',
  ],
  [
    'unicode edges',
    '\ufeffBOM start\n\n\u200bzero width and \u202eright-to-left override\n\n中文段落。日本語のテキスト。\n',
  ],
  [
    'escapes entities hard breaks',
    'Line one  \nline two\\\nline three\n\n&lt;tag&gt; &amp; &copy; &#169;\n\n\\*not emphasis\\*\n',
  ],
  [
    'links images autolinks',
    '[inline](https://example.com/a_(b)) and ![img](https://example.com/i.png "t")\n\n<https://example.com/auto> and https://example.com/bare\n',
  ],
  ['thematic breaks and ambiguity', 'Paragraph\n\n---\n\n***\n\n___\n\n- - -\n\nAfter\n'],
  ['blockquote fence and ref', '> ```js\n> const x = 1;\n> ```\n\n> [r]: https://example.com/r\n'],
  ['deep container hazards', '> > > > > [foo]: /url\n\nsee [foo]\n'],
  ['list indented continuation after blank', '- item\n\n  indented continuation\n\n- next\n'],
  [
    'mixed containers',
    '> - list in quote\n>\n>   continued\n\n1. ordered\n   - nested\n\n     code?\n',
  ],
  [
    'trailing spaces and no final newline',
    'Paragraph with trailing spaces   \n\nSecond paragraph   ',
  ],
  ['lone blanks and tabs', '\tTabbed line\n\n \n\n\t- tab list?\n\nEnd\n'],
  ['html self closing and malformed', '<hr/>\n\n<div class="a">\n<p>unclosed\n\nAfter\n'],
  ['task list and strikethrough', '- [x] done\n- [ ] todo\n\n~~struck~~ text\n'],
  ['nested fence inside list', '- item\n\n  ```js\n  const x = 1;\n  ```\n\n- next\n'],
  ['fence with 4-space indent', 'Para\n\n    ```js\n    code\n    ```\n\nAfter\n'],
  ['setext after list', '- item\n\n---\n\nAfter\n'],
  ['heading closing hashes', '## Heading ##\n\n### Another ### trailing\n'],
  ['link reference multiline', 'See [foo].\n\n[foo]:\nhttps://example.com/multiline\n'],
  ['link reference indented', 'See [foo].\n\n   [foo]: https://example.com/indented\n'],
  ['reference in html-ish', 'See [foo].\n\n<div>\n[foo]: https://example.com/x\n</div>\n'],
  ['footnote ref before definition nested', 'See[^1].\n\n> [^1]: nested def\n'],
  ['adjacent code fences', '```\na\n```\n```\nb\n```\n\nAfter\n'],
  ['long unbroken tail', `Intro\n\n${'word '.repeat(520)}\n`],
  ['long single line', `${'x'.repeat(2400)}\n\nAfter\n`],
  ['existing plain prose', 'Plain paragraph\n\nSecond paragraph'],
  ['existing reference link', 'See [docs][d].\n\n[d]: https://example.com'],
  ['existing details', '<details>\n\n**bold**\n\n</details>\n'],
  ['existing div unclosed', '<div>\n\ntext\n'],
  ['existing table html', '<table>\n\n<tr><td>x</td></tr>\n\n</table>\n'],
  ['existing php', '<?php\n\nx\n\n?>\n'],
  ['existing ref multiline', 'See [foo].\n\n[foo]:\n/url\n'],
  ['existing ref list', 'See [foo].\n\n- [foo]: /url\n'],
  ['existing ref quote', 'See [foo].\n\n> [foo]: /url\n'],
  ['existing inline html between blocks', 'First <em>one</em>\n\nSecond <strong>two</strong>\n'],
  ['multiline reference label', 'See [foo bar].\n\n[foo\nbar]: https://example.com/multi\n'],
  [
    'multiline reference label nested',
    'See [foo bar].\n\n> [foo\n> bar]: https://example.com/multi\n',
  ],
  ['inline span across paragraphs', 'Text <span>open\n\nsecond close</span>\n'],
  ['inline div across paragraphs', 'Text <div>x</div> more\n\nNext\n'],
  ['inline div spanning paragraphs', 'Text <div>open\n\nclose</div>\n'],
  ['inline comment across paragraphs', 'Text <!-- open\n\nclose --> end\n'],
  [
    'backtick in fence info hides later ref',
    'See [x].\n\n```js`bad\n\n[x]: https://example.com/x\n',
  ],
  ['empty bullet list marker', '-\n\n- item\n'],
  ['empty ordered list marker', '1.\n\n2. item\n'],
  ['list item fence spanning blank', '- ```js\n  code\n\n  more\n  ```\n'],
  ['list item indented fence spanning blank', '- item\n\n    ```js\n    a\n\n    b\n    ```\n'],
  ['blockquote fence with blank marker', '> ```js\n> a\n>\n> b\n> ```\n\nAfter\n'],
  ['tildes with backticks info', '~~~js`\ncode\n~~~\n\nAfter\n'],
  ['malformed closing fence text', '```\ncode\n``` trailing\n\nAfter\n'],
  ['table row fence-like', '| a | b |\n|---|---|\n| ``` | x |\n\nAfter\n'],
  ['table no leading pipe fence line', 'a | b\n---|---\n```\n\nAfter\n'],
  ['reference def after fake fence', 'See [x].\n\n```js`bad\nmore\n\n[x]: https://example.com/x\n'],
  ['blockquote split by blank', '> first\n\n> second\n'],
  ['blockquote list split by blank', '> - first\n\n> - second\n'],
  ['blockquote list continuation after blank', '> - first\n\n>   continuation\n'],
  ['blockquote list then top list', '> - first\n\n- second\n'],
  ['list then blockquote after blank', '- first\n\n> second\n'],
  ['list blockquote continuation', '- > first\n\n  > second\n'],
  ['list blockquote then top quote', '- > first\n\n> second\n'],
  ['nested ordered lists', '1. first\n\n   1. nested\n\n2. second\n'],
  ['list continuation two spaces', '- first\n\n  continuation\n'],
  ['list continuation tab', '- first\n\n\tcontinuation\n'],
  ['thematic then list', '* * *\n\n- item\n'],
  ['hr then list', '---\n\n- item\n'],
  ['inline span not line start', 'A <span>open\n\nclose</span>\n'],
  ['inline img mid line', 'A <img src=x onerror=alert(1)> image\n\nNext\n'],
  ['inline script mid line', 'A <script>alert(1)</script> tag\n\nNext\n'],
  ['list item with empty marker continuation', '-\n\n  continuation\n'],
  ['ordered empty marker continuation', '1.\n\n  continuation\n'],
  [
    'tab blank line inside table',
    '| a | b |\n|---|---|\n| 1 | 2 |\n\t\n| A | B |\n|---|---|\n| 3 | 4 |\n',
  ],
  ['space tab blank line inside table', '| a | b |\n|---|---|\n| 1 | 2 |\n \t\n| 3 | 4 |\n'],
  ['tab only line between paragraphs', 'First line\n\t\nSecond line\n'],
  ['nbsp only line between lines', 'First line\n\u00a0\nSecond line\n'],
  ['form feed only line', 'First line\n\f\nSecond line\n'],
  ['lone cr line endings', 'Para one\r\rPara two\r'],
  ['lone cr before fence', 'text\r```js\ncode\n\nmore\n'],
  ['lone cr before list continuation', '- item\r\r  continuation\n'],
  ['tab indented code spanning blank', '\t- item\n\n\t  continuation\n'],
  ['double tab code spanning blank', '\t\tcode\n\n\t\tmore\n'],
  ['tab list continuation across blank', '- item\n\n\t\tcontinuation\n'],
  ['table row with tab blank after', 'a | b\n---|---\n1 | 2\n\t\n- item\n'],
  ['unicode separators', 'First\u2028Second\u2029Third\n\nAfter\n'],
];

const BLOCK_TEMPLATES = [
  'Plain paragraph text.',
  'First line\nsecond line with **bold** and *emphasis*.',
  '# Heading\n\nParagraph under heading.',
  'Setext heading\n===\n\nAnother\n---',
  '---',
  '* * *',
  '- item one\n- item two',
  '- loose one\n\n- loose two',
  '-',
  '1.',
  '1. first\n2. second',
  '1) first\n2) second',
  '- item\n  continuation',
  '- item\n\n  continuation',
  '- item\n\n\tcontinuation',
  '- item\n\n    indented continuation',
  '> quote',
  '> quote\n> second',
  '> - list in quote',
  '> > nested quote',
  '> lazy\ncontinuation',
  '```js\nconst x = 1;\n```',
  '```js\n\nconst x = 1;\n```',
  '```js`bad\nconst x = 1;',
  '~~~text\ncode\n~~~',
  '    indented\n    code',
  '    indented\n\n    code',
  '<div>\ncontent\n</div>',
  '<div>',
  '</div>',
  '<!-- comment -->',
  '<span>inline</span>',
  'text <span>open',
  'close</span>',
  'text <div>open',
  '</div> tail',
  '| a | b |\n|---|---|\n| 1 | 2 |',
  'a | b\n---|---\n1 | 2',
  '[x]: https://example.com/x',
  '[foo\nbar]: https://example.com/multi',
  '[^1]: footnote body',
  'See [x], [foo bar], and [^1].',
  'Inline `code <tag>` here.',
  'Line with trailing spaces  \nnext',
  '\\*escaped\\* and &amp;',
  'Caf\u00e9 \u65e5\u672c\u8a9e \ud83d\ude00',
  'Trailing spaces and tab\t',
];

const CONTAINER_PREFIXES = [
  '',
  '> ',
  '- ',
  '  ',
  '    ',
  '\t',
  '\t\t',
  ' \t',
  '   ',
  '1. ',
  '1) ',
  '10. ',
  '> > ',
  '> > > ',
  '> - ',
  '>   ',
  '-   ',
  '* ',
  '+ ',
];

function prefixBlock(block, prefix) {
  return block
    .split('\n')
    .map((line) => (line ? prefix + line : line))
    .join('\n');
}

function randomDocument(rand) {
  const parts = [];
  const blockCount = 1 + Math.floor(rand() * 4);
  for (let block = 0; block < blockCount; block += 1) {
    let text = BLOCK_TEMPLATES[Math.floor(rand() * BLOCK_TEMPLATES.length)];
    if (rand() < 0.25 && text.trim()) {
      text = prefixBlock(text, CONTAINER_PREFIXES[Math.floor(rand() * CONTAINER_PREFIXES.length)]);
    }
    if (rand() < 0.2) {
      text = text
        .split('\n')
        .map((line) =>
          rand() < 0.25 && line.trim()
            ? CONTAINER_PREFIXES[Math.floor(rand() * CONTAINER_PREFIXES.length)] + line
            : line
        )
        .join('\n');
    }
    if (rand() < 0.18 && text.length > 3) {
      const index = Math.floor(rand() * text.length);
      const insert = ['<', '>', '[', ']', ':', '-', '*', '`', '~', '\r', '\t', ' '][
        Math.floor(rand() * 12)
      ];
      const end = rand() < 0.5 ? index + 1 : text.length;
      text = text.slice(0, index) + insert + text.slice(end);
    }
    if (rand() < 0.12) text = text.toUpperCase();
    parts.push(text);
    if (block + 1 < blockCount) {
      const separators = ['\n\n', '\r\n\r\n', '\n', '\n \n', '\n\n\n', '\n\t\n'];
      parts.push(separators[Math.floor(rand() * separators.length)]);
    }
  }
  let doc = parts.join('');
  if (rand() < 0.2) doc = doc.replace(/\n$/u, '');
  if (rand() < 0.1) doc = `\ufeff${doc}`;
  if (rand() < 0.1) doc = doc.replace(/\n/gu, '\r\n');
  if (rand() < 0.08) doc = doc.replace(/\n/gu, '\r');
  return doc;
}

function buildPairCases(seed) {
  const cases = [];
  const separators = ['\n\n', '\n', '\r\n\r\n'];
  let index = 100000;
  for (let left = 0; left < BLOCK_TEMPLATES.length; left += 1) {
    for (let right = 0; right < BLOCK_TEMPLATES.length; right += 1) {
      for (const separator of separators) {
        const markdown = `${BLOCK_TEMPLATES[left]}${separator}${BLOCK_TEMPLATES[right]}`;
        const entry = buildCase(markdown, index, seed);
        entry.name = `pair-${left}-${right}-${separator === '\n' ? 'nl' : separator === '\r\n\r\n' ? 'crlf' : 'blank'}`;
        cases.push(entry);
        index += 1;
      }
    }
  }
  return cases;
}

function buildCase(markdown, index, seed) {
  const rand = mulberry32((seed ^ (index * 2654435761)) >>> 0);
  const modes = ['whole', 'lines'];
  if (markdown.length <= 700) modes.push(`random:${Math.floor(rand() * 0x7fffffff)}:1:9`);
  else modes.push(`random:${Math.floor(rand() * 0x7fffffff)}:1:64`);
  if (markdown.length <= 260) modes.push(`random:${Math.floor(rand() * 0x7fffffff)}:1:2`);
  return { id: index, markdown, modes };
}

function createServer() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };
  return http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/__fuzzer.html') {
      response.writeHead(200, { 'content-type': types['.html'] });
      response.end(
        '<!doctype html><meta charset="utf-8"><body>' +
          '<script src="/node_modules/marked/lib/marked.umd.js"></script>' +
          '<script src="/node_modules/dompurify/dist/purify.min.js"></script>'
      );
      return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/u, '');
    const absolute = path.resolve(repoRoot, relative);
    if (
      !absolute.startsWith(repoRoot + path.sep) ||
      !fs.existsSync(absolute) ||
      fs.statSync(absolute).isDirectory()
    ) {
      response.writeHead(404);
      response.end('not found');
      return;
    }
    response.writeHead(200, {
      'content-type': types[path.extname(absolute)] || 'application/octet-stream',
    });
    fs.createReadStream(absolute).pipe(response);
  });
}

const RUNNER_SOURCE = String.raw`
async function runCases(cases) {
  const streamMarkdown = await import('/src/utils/streamMarkdown.js');
  const domSanitizer = await import('/src/utils/domSanitizer.js');
  const chatDom = await import('/src/chat/ChatDom.js');
  const renderMarkdown = domSanitizer.renderMarkdown;
  function chunkText(markdown, spec) {
    if (spec === 'whole') return [markdown];
    if (spec === 'lines') {
      const chunks = [];
      let start = 0;
      for (let index = 0; index < markdown.length; index += 1) {
        if (markdown[index] === '\n') {
          chunks.push(markdown.slice(start, index + 1));
          start = index + 1;
        }
      }
      if (start < markdown.length) chunks.push(markdown.slice(start));
      return chunks;
    }
    const [kind, seedText, minText, maxText] = spec.split(':');
    if (kind !== 'random') throw new Error('unknown mode ' + spec);
    let state = Number(seedText) >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
    const min = Number(minText);
    const max = Number(maxText);
    const chunks = [];
    let offset = 0;
    while (offset < markdown.length) {
      const size = min + Math.floor(next() * (max - min + 1));
      chunks.push(markdown.slice(offset, offset + size));
      offset += size;
    }
    return chunks;
  }
  function renderIncremental(markdown, chunks) {
    const element = document.createElement('div');
    const state = streamMarkdown.createStreamingMarkdownState();
    let accumulated = '';
    for (const chunk of chunks) {
      accumulated += chunk;
      streamMarkdown.renderStreamingMarkdownDelta({
        element,
        delta: chunk,
        state,
        accumulatedText: accumulated,
        renderMarkdown,
        documentRef: document,
        DOMParserCtor: DOMParser,
        hidden: false,
      });
    }
    if (accumulated !== markdown) throw new Error('chunk reconstruction mismatch');
    const canReuse = streamMarkdown.canReuseStreamedMarkdownDom(state, markdown);
    let reused = false;
    if (canReuse) {
      reused = streamMarkdown.finalizeStreamedMarkdownDom({
        element,
        state,
        renderMarkdown,
        documentRef: document,
        DOMParserCtor: DOMParser,
      });
    }
    if (!reused) chatDom.renderMarkdownInto(element, markdown);
    return { html: element.innerHTML, canReuse, reused };
  }
  const mismatches = [];
  let comparisons = 0;
  let reusable = 0;
  let reuses = 0;
  for (const testCase of cases) {
    const fullElement = document.createElement('div');
    chatDom.renderMarkdownInto(fullElement, testCase.markdown);
    const fullHtml = fullElement.innerHTML;
    for (const mode of testCase.modes) {
      comparisons += 1;
      const chunks = chunkText(testCase.markdown, mode);
      const result = renderIncremental(testCase.markdown, chunks);
      if (result.canReuse) reusable += 1;
      if (result.reused) reuses += 1;
      if (result.html !== fullHtml) {
        mismatches.push({
          id: testCase.id,
          mode,
          canReuse: result.canReuse,
          reused: result.reused,
          markdown: testCase.markdown,
          fullHtml,
          incrementalHtml: result.html,
          name: testCase.name || null,
        });
      }
    }
  }
  return { comparisons, reusable, reuses, mismatches };
}
window.runCases = runCases;
`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const cases = [];
  let index = 0;
  for (const [name, markdown] of STRUCTURED_FIXTURES) {
    const entry = buildCase(markdown, index, options.seed);
    entry.name = name;
    cases.push(entry);
    index += 1;
  }
  if (options.pairs) cases.push(...buildPairCases(options.seed));
  index = 200000;
  const rand = mulberry32(options.seed);
  for (let generated = 0; generated < options.cases; generated += 1) {
    const markdown = randomDocument(rand);
    const entry = buildCase(markdown, index, options.seed);
    entry.name = `random-${generated}`;
    cases.push(entry);
    index += 1;
  }

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/__fuzzer.html`);
    await page.addScriptTag({ content: RUNNER_SOURCE });
    const totals = { comparisons: 0, reusable: 0, reuses: 0, mismatches: [] };
    for (let offset = 0; offset < cases.length; offset += options.batchSize) {
      const batch = cases.slice(offset, offset + options.batchSize);
      const result = await page.evaluate((entries) => window.runCases(entries), batch);
      totals.comparisons += result.comparisons;
      totals.reusable += result.reusable;
      totals.reuses += result.reuses;
      totals.mismatches.push(...result.mismatches);
    }
    const reuseFailures = totals.mismatches.filter((entry) => entry.canReuse);
    console.log(
      `fuzz-stream-markdown: cases=${cases.length} comparisons=${totals.comparisons} ` +
        `canReuse=${totals.reusable} reused=${totals.reuses} mismatches=${totals.mismatches.length} ` +
        `reuseFailures=${reuseFailures.length} seed=${options.seed}`
    );
    const unique = new Map();
    for (const failure of totals.mismatches) {
      const key =
        failure.name && !failure.name.startsWith('random-') ? failure.name : failure.markdown;
      if (!unique.has(key)) unique.set(key, failure);
    }
    console.log(`unique failing inputs: ${unique.size}`);
    const shown = options.verbose ? [...unique.values()] : [...unique.values()].slice(0, 12);
    for (const failure of shown) {
      console.log('---');
      console.log(
        `name=${failure.name} id=${failure.id} mode=${failure.mode} canReuse=${failure.canReuse} reused=${failure.reused}`
      );
      console.log('markdown:', JSON.stringify(failure.markdown));
      if (options.verbose) {
        console.log('full:', JSON.stringify(failure.fullHtml));
        console.log('incremental:', JSON.stringify(failure.incrementalHtml));
      }
    }
    if (reuseFailures.length > 0) process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

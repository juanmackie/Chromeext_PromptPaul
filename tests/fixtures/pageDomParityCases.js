/** @fileoverview Input corpus for the pageDom/state-key parity fixture. Data only; the expected
 * outputs in pageDomParity.json were generated from the pre-optimization implementation at
 * 4a8f164 so the optimization can be checked byte-for-byte against the old behavior. */
export const PAGE_DOM_ELEMENT_CASES = [
  { id: 'empty', raw: {}, index: 0 },
  { id: 'undefined-raw', raw: undefined, index: 3 },
  { id: 'nulls', raw: { tag: null, role: null, label: null, value: null }, index: 1 },
  { id: 'blank-tag', raw: { tag: '   ' }, index: 0 },
  {
    id: 'sensitive-password',
    raw: {
      tag: 'input',
      type: 'password',
      name: 'password',
      value: 'super-secret',
      placeholder: 'Password',
      title: 'Enter',
      error: 'Password must be 8 chars',
      invalid: true,
      editable: true,
    },
    index: 2,
  },
  {
    id: 'sensitive-hidden',
    raw: { tag: 'input', type: 'hidden', value: 'hidden-value' },
    index: 0,
  },
  { id: 'sensitive-file', raw: { tag: 'input', type: 'file', value: 'file-value' }, index: 0 },
  {
    id: 'sensitive-api-key',
    raw: { tag: 'input', label: 'API key', value: 'sk-1234567890abcdef', valuePresent: true },
    index: 0,
  },
  {
    id: 'sensitive-card-link',
    raw: { tag: 'a', role: 'link', label: 'Credit card payments', text: 'Credit card payments' },
    index: 0,
  },
  {
    id: 'non-sensitive-cards',
    raw: { tag: 'a', role: 'link', label: 'Video Cards', text: 'Video Cards' },
    index: 0,
  },
  {
    id: 'link-query-target',
    raw: {
      tag: 'a',
      role: 'link',
      href: 'https://example.test/path?q=token#frag',
      target: '_BLANK',
      download: true,
      linkHasQueryOrFragment: true,
      text: 'Link <x> & y',
    },
    index: 4,
  },
  { id: 'link-invalid', raw: { tag: 'a', href: 'javascript:alert(1)', target: 'x' }, index: 0 },
  { id: 'link-relative', raw: { tag: 'a', href: 'not a url' }, index: 0 },
  { id: 'link-empty', raw: { tag: 'a', href: '' }, index: 0 },
  {
    id: 'link-credentials',
    raw: {
      tag: 'a',
      role: 'link',
      href: 'https://user:pass@example.test/secret?x=1#y',
      linkHasQueryOrFragment: true,
    },
    index: 0,
  },
  {
    id: 'submit-recursion',
    raw: {
      tag: 'button',
      label: 'Submit',
      submitControl: {
        tag: 'input',
        type: 'submit',
        value: 'Submit value',
        submitControl: { tag: 'input', name: 'nested' },
      },
    },
    index: 0,
  },
  {
    id: 'caps-and-controls',
    raw: {
      tag: 'button',
      error: 'x'.repeat(300),
      value: 'v'.repeat(300),
      text: 't\u0000  t\n t',
      name: 'n',
      label: '  spaced  ',
    },
    index: 0,
  },
  {
    id: 'form-method',
    raw: {
      tag: 'input',
      formMethod: 'POST',
      formActionOrigin: 'https://forms.example.test/action?x=1',
    },
    index: 0,
  },
  { id: 'form-method-dialog', raw: { tag: 'input', formMethod: 'dialog' }, index: 0 },
  { id: 'form-method-invalid', raw: { tag: 'input', formMethod: 'put' }, index: 0 },
  {
    id: 'aria-and-flags',
    raw: {
      tag: 'input',
      haspopup: 'menu',
      current: 'page',
      checked: 'mixed',
      expanded: false,
      selected: true,
      pressed: false,
      editable: true,
      newlyVisible: true,
      focused: true,
      inForm: true,
      invalid: true,
      disabled: false,
    },
    index: 0,
  },
  {
    id: 'aria-listbox',
    raw: {
      tag: 'input',
      haspopup: 'listbox',
      current: 'date',
      checked: false,
      expanded: true,
      selected: false,
      pressed: true,
    },
    index: 0,
  },
  {
    id: 'unicode-frame',
    raw: {
      tag: 'button',
      frameOrigin: 'https://frame.example.test',
      elementKey: 'page-1:4',
      domId: 'id',
      role: 'button',
      label: '  label  ',
      name: 'name',
      text: 'Unicode \u00e9\u3042\ud83d\ude00 combining e\u0301',
    },
    index: 7,
  },
  {
    id: 'redaction-number',
    raw: { tag: 'textarea', value: '1234 5678 9012 3456 bearer abcdefghijklmnop' },
    index: 0,
  },
  { id: 'redaction-ssn', raw: { tag: 'textarea', value: 'SSN 123-45-6789' }, index: 0 },
  { id: 'redaction-bearer', raw: { tag: 'input', value: 'Bearer ABCDEFGH' }, index: 0 },
  {
    id: 'falsy-value-kinds',
    raw: {
      tag: 'button',
      value: 123,
      text: 456,
      checked: 'weird',
      expanded: 'yes',
      disabled: 'false',
    },
    index: 0,
  },
  { id: 'zero-index', raw: { tag: 'button', index: 0, text: 'Zero' }, index: 5 },
  { id: 'negative-index-raw', raw: { tag: 'button', index: -1, text: 'Negative' }, index: 5 },
  { id: 'nul-only', raw: { tag: 'button', error: '\u0000', value: '\u0000' }, index: 0 },
  { id: 'primitive-raw', raw: 'primitive', index: 0 },
];

export const PAGE_DOM_SNAPSHOT_CASES = [
  { id: 'empty', input: {} },
  { id: 'no-elements', input: { snapshotId: 'snap-none', elements: null, regions: [] } },
  {
    id: 'basic',
    input: {
      snapshotId: 'snap-1',
      url: 'https://example.test/a?q=token#x',
      title: 'Title',
      header: 'H',
      footer: 'F',
      content: 'c',
      readableContent: 'r',
      fingerprint: 'fp',
      routeId: 'ABCDEF01',
      routeChanged: true,
      webMcpAvailable: true,
      elements: [
        { tag: 'button', label: 'Go', text: 'Go' },
        { tag: 'input', role: 'textbox', label: 'Name', value: 'Ada' },
      ],
    },
  },
  {
    id: 'invalid-urls-controls',
    input: {
      snapshotId: 'snap-2',
      url: 'not a url?x=1#y',
      title: '  spaced  ',
      header: 'h\u0000h',
      footer: 'f\r\nf',
      content: 'a\u0000b\r\nc  ',
      readableContent: 'read\u0000able',
      fingerprint: '',
      routeId: 'xyz',
      elements: [{ tag: 'button', text: 'Ok' }],
    },
  },
  {
    id: 'falsy-ids',
    input: {
      snapshotId: 0,
      url: '',
      title: 0,
      header: 0,
      footer: 0,
      fingerprint: 0,
      routeId: 0,
      elements: [{ tag: 'button' }],
    },
  },
  {
    id: 'sensitive-focused',
    input: {
      snapshotId: 'focus',
      focusedElement: {
        index: 0,
        tag: 'input',
        type: 'password',
        value: 'secret',
        label: 'Password',
      },
      elements: [{ tag: 'button' }],
    },
  },
  {
    id: 'link-focused',
    input: {
      snapshotId: 'focus2',
      focusedElement: { index: '3', tag: 'a', href: 'https://x.test/p?q=1', text: 'L' },
      elements: [{ tag: 'button' }],
    },
  },
  {
    id: 'regions-filter',
    input: {
      snapshotId: 'regions',
      elements: Array.from({ length: 40 }, (_, index) => ({
        index,
        tag: 'button',
        label: `B${index}`,
      })),
      regions: [
        { id: 'region-0', indices: [0, 1, 2, 2, 500, -1, '4'], elementCount: 6 },
        { id: '', indices: [], elementCount: 0 },
        { indices: [39, 38], elementCount: 2 },
        { id: 'region-x', indices: [1], elementCount: 1 },
        ...Array.from({ length: 15 }, (_, index) => ({
          id: `region-${index + 4}`,
          indices: [index],
          elementCount: index,
        })),
      ],
    },
  },
  {
    id: 'regions-empty',
    input: { snapshotId: 'regions-empty', elements: [{ tag: 'button' }], regions: [] },
  },
  {
    id: 'regions-not-array',
    input: { snapshotId: 'regions-none', elements: [{ tag: 'button' }], regions: 'x' },
  },
  {
    id: 'scroll-containers',
    input: {
      snapshotId: 'scroll',
      elements: [{ tag: 'button' }],
      scroll: { x: 0, y: 100, weird: 'yes' },
      scrollContainers: Array.from({ length: 20 }, (_, index) => ({
        index,
        key: `k${index}`,
        top: index,
        left: index,
      })),
      regionId: 'region-12',
    },
  },
  {
    id: 'region-id-invalid',
    input: { snapshotId: 'region-id', elements: [{ tag: 'button' }], regionId: 'region-x' },
  },
  {
    id: 'sparse-region-indices',
    input: {
      snapshotId: 'sparse-region',
      elements: [
        { index: 0, tag: 'button' },
        { index: 1, tag: 'button' },
      ],
      regions: [
        {
          id: 'region-0',
          indices: (() => {
            const indices = new Array(4);
            indices[1] = 1;
            return indices;
          })(),
          elementCount: 4,
        },
      ],
    },
  },
  {
    id: 'form-notices',
    input: {
      snapshotId: 'notices',
      elements: [],
      formNotices: [
        { kind: 'ALERT', text: '  hello  ' },
        { kind: 'status', text: 's\u0000t' },
        { kind: 'error', text: '' },
        { kind: 'bogus', text: 'x' },
        { kind: 'alert', text: 'Bearer abcdefghijklmnop' },
        ...Array.from({ length: 12 }, (_, index) => ({ kind: 'status', text: `notice ${index}` })),
      ],
    },
  },
  {
    id: 'metrics',
    input: {
      snapshotId: 'metrics',
      elements: [{ tag: 'button' }],
      metrics: { a: 1, nested: { b: 2 } },
    },
  },
  {
    id: 'outline',
    input: {
      snapshotId: 'outline',
      observationFormat: 'outline',
      content: Array.from(
        { length: 800 },
        (_, index) => `[${index}] <button label="Control ${index}">`
      ).join('\n'),
      elements: [{ tag: 'button' }],
    },
  },
  {
    id: 'outline-cleanup',
    input: {
      snapshotId: 'outline-cleanup',
      observationFormat: 'outline',
      content: '  a\u0000b\r\nc  ',
      elements: [{ tag: 'button' }],
    },
  },
  {
    id: 'max-chars-small',
    input: {
      snapshotId: 'caps',
      maxChars: 500,
      elements: Array.from({ length: 30 }, (_, index) => ({
        index,
        tag: 'button',
        label: `Control ${index}`,
        text: `Text ${index}`,
      })),
    },
  },
  {
    id: 'max-elements',
    input: {
      snapshotId: 'max-elements',
      elements: Array.from({ length: 250 }, (_, index) => ({ index, tag: 'button' })),
    },
  },
  {
    id: 'payload-truncation',
    input: {
      snapshotId: 'payload-truncation',
      elements: Array.from({ length: 200 }, (_, index) => ({
        index,
        tag: 'button',
        label: 'L'.repeat(120),
        text: 'T'.repeat(320),
      })),
    },
  },
  {
    id: 'element-value-budget',
    input: {
      snapshotId: 'value-budget',
      elements: Array.from({ length: 60 }, (_, index) => ({
        index,
        tag: 'textarea',
        label: 'Notes',
        value: 'x'.repeat(160),
      })),
    },
  },
  {
    id: 'unicode',
    input: {
      snapshotId: 'unicode',
      url: 'https://\u4f8b\u3048.test/\u30d1\u30b9?q=\ud83d\ude00',
      elements: [
        { tag: 'button', label: '\u00e9\u3042\ud83d\ude00', text: 'combining e\u0301' },
        { tag: 'button', label: '\ufeff\ufefflead' },
      ],
    },
  },
  {
    id: 'falsy-element-list',
    input: {
      snapshotId: 'falsy-elements',
      elements: [
        null,
        undefined,
        0,
        '',
        false,
        { tag: '' },
        { tag: 'div' },
        { contenteditable: true, tag: '' },
        { tag: 'button', text: 'Kept' },
      ],
    },
  },
  {
    id: 'focused-sensitive-value',
    input: {
      snapshotId: 'focused-value',
      focusedElement: { index: 2, tag: 'input', label: 'City', value: 'Brisbane', text: 'City' },
      elements: [{ tag: 'button' }],
    },
  },
];

export const PAGE_ACTION_URL_CASES = [
  { id: 'undefined', value: undefined, options: {} },
  { id: 'null', value: null, options: {} },
  { id: 'empty', value: '', options: {} },
  { id: 'zero', value: 0, options: {} },
  { id: 'false', value: false, options: {} },
  { id: 'nan', value: NaN, options: {} },
  { id: 'relative', value: 'not a url', options: {} },
  { id: 'javascript', value: 'javascript:alert(1)', options: {} },
  { id: 'https-query', value: 'https://example.test/path?q=1#h', options: {} },
  { id: 'http-private', value: 'http://127.0.0.1:8080/admin', options: { requireRoot: true } },
  { id: 'file', value: 'file:///tmp/page.html', options: { allowNonHttp: true } },
  {
    id: 'credentials',
    value: 'https://user:pass@example.test/p',
    options: { rejectCredentials: true },
  },
  { id: 'require-string-number', value: 5, options: { requireString: true } },
  { id: 'max-chars', value: `https://example.test/${'a'.repeat(120)}`, options: { maxChars: 64 } },
  { id: 'root-ok', value: 'https://example.test/', options: { requireRoot: true } },
  { id: 'root-hash', value: 'https://example.test/#top', options: { requireRoot: true } },
  { id: 'uppercase-scheme', value: 'HTTPS://EXAMPLE.TEST/A', options: {} },
  { id: 'unicode-host', value: 'https://\u4f8b\u3048.test/\u30d1\u30b9?q=1', options: {} },
  { id: 'whitespace', value: '  https://example.test/x  ', options: {} },
  {
    id: 'long-url',
    value: `https://example.test/${'a'.repeat(3000)}`,
    options: { maxChars: 2048 },
  },
];

export const ACT_STATE_KEY_CASES = [
  {
    id: 'server-snapshot',
    snapshot: {
      snapshotId: 's1',
      url: 'https://example.test/list',
      routeId: 'abcdef01',
      fingerprint: 'fp-1',
      scroll: { x: 0, y: 0 },
      scrollContainers: [{ key: 'k', index: 0, top: 1, left: 2 }],
      focusedElement: { index: 2, tag: 'input', label: 'F', frameOrigin: 'https://f.test' },
      elements: [
        {
          index: 0,
          tag: 'button',
          role: 'button',
          label: 'L',
          value: 'v',
          disabled: false,
          checked: false,
          sensitive: false,
        },
        { index: 1, tag: 'a', href: 'https://x.test/p', target: '_blank', text: 'T' },
      ],
      formNotices: [{ kind: 'alert', text: 'n' }],
    },
  },
  {
    id: 'empty-fields',
    snapshot: {
      snapshotId: 's2',
      url: '',
      routeId: '',
      fingerprint: '',
      elements: [],
      formNotices: [],
    },
  },
  {
    id: 'null-fields',
    snapshot: {
      snapshotId: 's3',
      url: '',
      routeId: '',
      fingerprint: '',
      scroll: null,
      scrollContainers: null,
      focusedElement: null,
      elements: null,
      formNotices: null,
    },
  },
  {
    id: 'falsy-fields',
    snapshot: {
      snapshotId: 's4',
      url: 0,
      routeId: 0,
      fingerprint: 0,
      elements: [],
      formNotices: undefined,
    },
  },
  {
    id: 'frame-origins',
    snapshot: {
      snapshotId: 's5',
      url: 'https://top.test/',
      routeId: 'deadbeef',
      fingerprint: 'fp-5',
      elements: [
        { index: 0, tag: 'button', frameOrigin: 'https://frame.test', label: 'F' },
        { index: 1, tag: 'button', frameOrigin: 'https://other.test', label: 'F' },
      ],
      formNotices: [],
    },
  },
  {
    id: 'weird-element-values',
    snapshot: {
      snapshotId: 's6',
      url: 'https://e.test/',
      routeId: 'abcdef01',
      fingerprint: 'fp-6',
      elements: [null, undefined, 0, '', false, { tag: 'x' }],
      formNotices: 'str',
    },
  },
  {
    id: 'sparse-elements',
    snapshot: Object.assign(
      {
        snapshotId: 's7',
        url: 'https://e.test/',
        routeId: 'abcdef01',
        fingerprint: 'fp-7',
        elements: new Array(3),
        formNotices: [],
      },
      {}
    ),
  },
  {
    id: 'duplicate-index',
    snapshot: {
      snapshotId: 's8',
      url: 'https://e.test/',
      routeId: 'abcdef01',
      fingerprint: 'fp-8',
      elements: [
        { index: 0, label: 'a' },
        { index: 0, label: 'b' },
      ],
      formNotices: [],
    },
  },
];

export const ACT_SCOPE_DIFF_CASES = [
  {
    id: 'identical',
    before: {
      snapshotId: 'a',
      fingerprint: 'f',
      elements: [{ index: 0, tag: 'button', label: 'A' }],
    },
    after: {
      snapshotId: 'a',
      fingerprint: 'f',
      elements: [{ index: 0, tag: 'button', label: 'A' }],
    },
  },
  {
    id: 'changed-value',
    before: { elements: [{ index: 9, tag: 'input', label: 'City', value: 'Birch' }] },
    after: { elements: [{ index: 9, tag: 'input', label: 'City', value: 'Cedar' }] },
  },
  {
    id: 'sensitive-value',
    before: {
      elements: [{ index: 9, tag: 'input', label: 'City', value: 'Birch', sensitive: true }],
    },
    after: {
      elements: [{ index: 9, tag: 'input', label: 'City', value: 'Cedar', sensitive: true }],
    },
  },
  {
    id: 'added-removed',
    before: {
      elements: [
        { index: 0, tag: 'button' },
        { index: 1, tag: 'button' },
      ],
    },
    after: {
      elements: [
        { index: 1, tag: 'button' },
        { index: 2, tag: 'button' },
      ],
    },
  },
  {
    id: 'duplicate-indices',
    before: {
      elements: [
        { index: 0, label: 'a' },
        { index: 0, label: 'b' },
      ],
    },
    after: { elements: [{ index: 0, label: 'b' }] },
  },
  {
    id: 'fallback-index',
    before: { elements: [{ label: 'no-index' }, { index: -1, label: 'negative' }] },
    after: { elements: [{ label: 'no-index' }, { index: 1, label: 'negative' }] },
  },
  {
    id: 'sparse-elements',
    before: { elements: new Array(3) },
    after: { elements: [{ index: 2, label: 'x' }] },
  },
  {
    id: 'boolean-flags',
    before: {
      elements: [
        {
          index: 0,
          disabled: false,
          checked: false,
          expanded: false,
          selected: false,
          pressed: false,
          valuePresent: false,
        },
      ],
    },
    after: {
      elements: [
        {
          index: 0,
          disabled: true,
          checked: 'mixed',
          expanded: true,
          selected: true,
          pressed: true,
          valuePresent: true,
        },
      ],
    },
  },
  {
    id: 'changed-metadata',
    before: {
      elements: [
        {
          index: 0,
          tag: 'button',
          role: 'button',
          label: 'A',
          region: 'r1',
          haspopup: 'menu',
          current: 'page',
        },
      ],
    },
    after: {
      elements: [
        {
          index: 0,
          tag: 'input',
          role: 'textbox',
          label: 'B',
          region: 'r2',
          haspopup: 'listbox',
          current: 'step',
        },
      ],
    },
  },
  {
    id: 'limits-truncate',
    before: { elements: Array.from({ length: 80 }, (_, index) => ({ index, label: `a${index}` })) },
    after: { elements: Array.from({ length: 80 }, (_, index) => ({ index, label: `b${index}` })) },
    limits: { maxChanges: 4 },
  },
  {
    id: 'unicode-labels',
    before: { elements: [{ index: 0, label: '\u00e9\u3042\ud83d\ude00' }] },
    after: { elements: [{ index: 0, label: 'e\u0301\u3042\ud83d\ude00' }] },
  },
];

# Brand style

The Prompt Paul website sets the brand. The extension follows it.

- Source of truth: `Static-Sites/promptpaul.juanmackie.com/assets/css/site.css`
  in the Static-Sites repository (published at
  `https://promptpaul.juanmackie.com`).
- Make no changes to the website as part of brand alignment. Copy values
  from the website into the extension. The deployed website can lag the
  local tree; the local tree is the design source.

## Where the brand lives in the extension

| Website (`site.css`)                              | Extension                                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `:root` / `:root[data-theme='dark']` custom props | `theme.css` (`--ext-*` tokens, Bootstrap `--bs-*` mapping)                                                                          |
| Plus Jakarta Sans (`@font-face`, 200–800)         | Bundled `fonts/plus-jakarta-sans.woff2` with its OFL text; declared in `theme.css`, copied by `scripts/build.js`                    |
| Buttons, pills, cards, chips                      | `ui-primitives.css`                                                                                                                 |
| Chat layout surfaces                              | `chat.css`                                                                                                                          |
| Options layout surfaces                           | `options.css`                                                                                                                       |
| Loading and toast states                          | `loading-states.css`                                                                                                                |
| Top Notch (shadow DOM, no `theme.css`)            | Token block at the top of the shadow styles in `content_script_notch.js`                                                            |
| Act glow and target highlight                     | `rgba(34, 73, 233, …)` / `#2249e9` in `content_script_notch.js`, `content_script_act_feedback.js`, `content_script_page_actions.js` |
| Outlook selection button and notice               | Inline styles in `content_script_outlook_compose.js`                                                                                |
| Extension icon (`assets/icons/`)                  | `icons/icon16.png`, `icon48.png`, `icon128.png` (16px generated from the website source)                                            |

Content-script surfaces name 'Plus Jakarta Sans' first in their font stack
but do not load the bundled font: it is not web-accessible, and widening
the manifest for a font is not worth it. They fall back to the system sans
stack on the host page.

## Values (copied from the website)

Light: background `#fcfbf7`, foreground `#111933`, card `#ffffff`,
primary `#2249e9` on `#ffffff`, muted `#edf1ff`, muted foreground
`#4f576e`, border `#dce0ec`, outline `#151f3c`, edge `#c3ceff`,
highlight `#ffe68c` (the selection-mark yellow; the site doodles use
`#ffca33`).

Dark: background `#10152a`, foreground `#f6f7ff`, card `#191f36`,
primary `#a4b8ff` on `#10152a`, muted `#252f52`, muted foreground
`#c2cae0`, border `#364160`, outline `#97aafa`, edge `#38498e`.

Shape: cards 1.2rem radius, small marks 0.65rem, answer panels 1rem,
prominent sheets 1.5rem, buttons and chips fully rounded (pills).
Borders are 1px soft (`--ext-border`); the 2px ink outline is reserved
for the one prominent sheet pattern, as on the website.

Shadows: soft diffuse levels (`0 3px 8px #23316206`,
`0 5px 18px #29386809`, `0 10px 36px #29386812`). The primary button
keeps the website's hard underside: `0 4px 0 #142d97` at rest in
`--ext-primary-deep`, hover lift `translateY(-3px)` with
`0 6px 0 var(--ext-edge)`, press `translateY(2px)`.

Type: Plus Jakarta Sans for body and display. Body weight 450 with zero
tracking and `word-spacing: 0.04em`; headings 800 with tight letter
spacing (`-0.03em` to `-0.04em`); small section labels uppercase and
bold (the website eyebrow set in sans, at panel sizes). Focus is a 3px
primary ring offset from the control by the background gap
(`--ext-focus-ring`). Code text uses `--ext-font-mono`, one stack for
macOS, Windows, and Linux. Extension pages pin the root at 16px and set
`text-rendering: geometricPrecision` so the rem-based scale and the
narrow Plus Jakarta Sans space render the same on every platform; do
not reintroduce platform defaults.

Tone: short, plain sentences. The website lede ("Highlight text. Ask
Paul.") is the voice for brand copy such as the Options heading.
Functional labels (button and section names) stay as they are.

## Extension-only derivations

The website defines no secondary fill, hover tint, chart ramp, or
semantic state colors. These extension values derive from the site
palette or keep their functional meaning; do not treat them as brand
drift:

- `--ext-primary-deep`: `#142d97` (light) is the website primary-button
  depth color; `#97aafa` (dark) is the website dark outline.
- `--ext-primary-bright`: hover tint between primary and edge that
  keeps its foreground readable (5.7:1 on white, light theme).
- `--ext-secondary` / `--ext-accent`: the website ink outline and its
  single blue, so solid-fill consumers keep a readable pairing.
- `--ext-input`: the website muted surface.
- `--ext-info`: follows primary instead of a second blue.
- `--ext-chart-*`: tints between primary, edge, and muted.
- Success, warning, destructive, and running hues keep their meanings.
- Legacy `--ext-gradient-*` and `--ext-ai-*` token names remain for
  existing consumers but resolve to flat website fills; the site uses
  no energy gradients. The Act permission chip keeps a primary-to-deep
  blue gradient so it stays distinct from a generic active chip.

## Updating the brand

1. Read the website values above in `site.css`. Do not edit the website.
2. Copy changed values into `theme.css` in all places they repeat: the
   light `:root` block, the dark block, the `prefers-color-scheme`
   fallback block, and the three `--bs-*-rgb` triplets. The
   `data-theme`, `.dark-theme`, and system-preference paths must agree.
3. Mirror color changes in the Top Notch token block and the Act
   glow/highlight literals listed in the table.
4. If the website font file changes, replace
   `fonts/plus-jakarta-sans.woff2` (and its OFL text) with the
   website's copy; `scripts/build.js` ships both.
5. If the website icon artwork changes, copy its 48px and 128px files
   over `icons/icon48.png` and `icons/icon128.png` and regenerate the
   16px file from the 128px source. (The 128px extension icon once held
   an unrelated trash-can glyph; the website mark replaced it.)
6. Run `npm run validate` and `npm run build:prod`; check the changed
   screens in Chrome/Edge, light and dark (`npm run test:browser`
   covers the automated pass). A build alone does not prove the visual
   result.

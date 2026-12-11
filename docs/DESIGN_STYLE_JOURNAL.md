# Amaya admin design style: the feminine journal notebook

Written 2026-12-11. This is the look we use for the admin pages and for new prototypes. Read it before designing anything new, so every page feels like the same notebook.

## The idea in one line

The admin is a **ruled paper notebook**: handwritten notes, washi tape, torn and shredded scraps of paper, soft honey and cocoa colors. It should feel cute and feminine, never like a SaaS dashboard.

## Rules Markie gave us (do not break these)

1. **No plenty of card boxes.** No grids of rounded cards, no glass or frosted panels, no boxed inputs. Use ruled lines, dashed rules, fill-in-the-blank lines and plain text instead.
2. **When something needs its own container, make it a scrap of paper**, not a card. Torn or shredded edges, a little tilt, a soft paper shadow, and washi tape.
3. **One memorable thing per screen.** On the restock modal it is the torn log-entry scrap. On the waste page it is the shredded entry scraps.
4. **Clear beats cute.** If people could get confused (what is this number? what does this button do?), label it in words ("cost ₱42.50", "Undo", "undone").
5. Prototype first in `docs/prototypes/`, check it at phone width, then port it.

## Tokens

| Role | Value |
|---|---|
| Paper | `#fffaf2` (scraps `#fffefb`) |
| Desk (behind the page) | `#f3ebe3` |
| Cocoa (main dark, buttons, title) | `#3b2619` |
| Brown (labels) | `#5a3b1e` |
| Amber (handwritten accents) | `#a8651f` |
| Honey highlighter | `#f8d98a` |
| Margin line rose | `#e0a99a` |
| Rose (circles, steppers) | `#c9726a` |
| Sage (good / live) | `#4d7a55` |
| Danger red (quantities wasted) | `#b4452f` |
| Ruled lines | `rgba(139, 94, 60, .15)` every 30px |
| Dashed rules | `#d9c3a6` |
| Muted text | `#7d6e63` |

Tape colors by meaning: sage `#cfe2c0`, butter `#f5dc8c`, peach `#f5c9a6`, rose `#eebdc2`, lilac `#d9cdee`. Pink striped washi `rgba(232,169,160,.9)` for decoration. Tan striped tape `rgba(232,166,64,.78)` for scraps.

## Type

- **Playfair Display 700**: page titles, item names, big numbers.
- **Caveat 600/700**: handwriting. Short notes, counts, quantities, "cost", stamps, scrap titles. Never long sentences (it gets too big and hard to read).
- **DM Sans 500-700**: everything small and functional (labels, dates, buttons, help text).
- Sentence case. No ALL CAPS labels.

## The building blocks

| Piece | How it is made |
|---|---|
| **Notebook page** | Paper color plus layered backgrounds: spiral holes on the left (radial gradient every 30px), a thin rose margin line, repeating ruled lines. |
| **Punched holes + washi** | Desktop modals: four dots across the top and a pink striped tape over the middle. |
| **Index tabs** | Square paper tabs with a torn top edge, sitting on a 2px cocoa rule. Active tab is cocoa with cream text. |
| **Fill-in-the-blank fields** | No input box. A label ("looking for", "paid ₱", "from") plus a dashed amber underline with Caveat text. Focus turns the line rose with a honey highlight. |
| **Circled choice** | Two options as handwriting. The chosen one gets a wobbly rose pencil circle (`border-radius: 60% 40% 55% 45% / 50% 60% 40% 50%`). |
| **Torn scrap** | A `clip-path: polygon(...)` with random jagged top and bottom. Wrapper has `filter: drop-shadow(...)` (a clipped element cannot have its own box-shadow). Rotate it about -1.2deg and tape it on. |
| **Shredded edge** | Bottom of the page or a scrap cut into stepped strips of different widths and heights (`calc(100% - Npx)`). Needs extra bottom padding (about 30px). |
| **Reason tape** | Small tape strip with a zigzag-cut end. It both holds the scrap and names the reason. |
| **Hand stamp** | Bordered Caveat text, rotated about -4deg ("undone", "Restocked!"). |
| **Buttons** | Square scraps of torn paper (cocoa for the main action, cream for the quiet one). Drop shadow follows the torn shape and the button drops 2px when pressed. |
| **Highlighter** | `linear-gradient(transparent 55%, color 55%, color 92%, transparent 92%)` behind a heading or a number. |
| **Gauge** | A dashed track with a sage fill (have), hatched honey (adding), hatched rose when over the max. |

Tear edges are generated in JS. Seed the random numbers (see `seeded()` in `AdminWasteTracker.jsx`) so a scrap keeps the same edge on every re-render.

## Where it is implemented

| Screen | Files |
|---|---|
| Desktop notebook shell (Menu, Inventory, Waste) | `src/assets/css/admin/MenuNotebook.css`, `InventoryNotebook.css`, `WasteNotebook.css` |
| Dashboard journal | `AdminDashboardJournal.css` |
| Withdraw dialog | `WithdrawModal.css` |
| **Restock dialog (pack / unit switch, torn log entry)** | `src/components/admin/inventory/InventoryActionModals.jsx` (`InventoryRestockForm`), `RestockJournal.css` (prefix `rj-`) |
| **Inventory on phones** | `InventoryMobileNotebook.css`, scoped to `.admin-inventory-page.is-mobile` and loaded after `AdminInventory.css` |
| **Waste lanyard (desktop swing, phone strip)** | `src/components/admin/WasteLanyard.jsx`, end of `WasteMobileNotebook.css` (prefixes `wl-`, `wlc-`) |
| **Waste and spoilage on phones** | `AdminWasteTracker.jsx` (mobile branch), `WasteMobileNotebook.css` (prefix `wm-`) |
| **Menu builder, Sizes step (torn input scraps + profit sticky)** | `AdminMenuManagement.jsx` (Sizes step), `MenuSizesJournal.css` (prefix `ms-`) |
| Prototypes (the source of truth for the look) | `docs/prototypes/restock-modal-prototype.html`, `waste-mobile-prototype.html`, `withdraw-modal-prototype.html`, `dashboard-mobile-prototype.html` and others |

## Behavior decisions that came with the design

- Restock modal: items with a pack size (`contentsPerPackage` above 1) can be restocked by packs (bags, boxes, ...) or by the base unit. The backend still receives the base unit. The label uses the item's own package unit and pluralizes "box" as "boxes".
- Restock preview shows `current to new total` and warns when it goes over the maximum, but still allows saving.
- Waste page on phones is a separate layout (`isMobile` at 800px), not a squeezed desktop. It reuses the same state and handlers.

## Shapes: square and torn, never round (decided 2026-12-11)

Markie asked for **no circles, no pills and no rounded boxes**. Every control is a square or rectangular piece of torn or shredded paper: the header icon, Refresh, Log waste, Undo, the phone Add button and the tabs.

How: the control has no background of its own. A `::before` layer is the paper, cut with `clip-path: polygon(...)` (jagged top and bottom). The control carries `filter: drop-shadow(...)`, which follows the torn shape (a `box-shadow` would be clipped). Reusable polygons live as `--wm-tear-a`, `--wm-tear-b` and `--wm-tear-top` in `WasteMobileNotebook.css`. Round things that are not controls (status dots, spiral holes, radio circles) can stay.

Converted so far: Waste (desktop and phone), the Restock dialog (`RestockJournal.css`: torn honey scrap behind the chosen bags / g, square torn - and + buttons, torn Confirm) and the phone Inventory page (`InventoryMobileNotebook.css`: torn item cards, summary scrap, torn tabs, torn Restock and Add). Gotcha: never put `position: relative` on a button that is already `position: fixed` (the Add button); the pseudo-element paper works with fixed too.

## Page header pattern (decided 2026-12-11)

Markie did not like the first header: a dark rounded-square icon, a crooked "entries today" note, tabs and filters squeezed side by side and cut off. Use this instead, as three clean rows on an 8px rhythm:

1. **Title row:** a square honey scrap-of-paper icon (tilted, torn edges, with a tiny pink tape), Playfair title, one plain sans subtitle line, then the handwritten live note on its own line. Right side: a cream torn-paper Refresh and a cocoa torn-paper Log waste.
2. **Tabs row:** only the index tabs, sitting on the cocoa rule.
3. **Filter row:** fill-in blanks side by side ("looking for ___   reason ___"), fixed widths (280px and 200px), same gap, nothing truncated.

Never put filters in the same row as the tabs. Never use a dark square icon tile. Implemented for Waste in `WasteMobileNotebook.css` (section "Desktop header, tabs and filters"). Reuse it when the Inventory and Menu headers get the same treatment.

## Inventory desktop: taped item scraps (decided 2026-12-11)

Prototype: `docs/prototypes/inventory-desktop-prototype.html`. Real code: `src/assets/css/admin/InventoryCute.css` (prefix `ic-`, scoped to `.admin-inventory-main`) and the `InventoryGridCard` and header in `AdminInventory.jsx`. Phone layout and the List view rows are not part of this yet.

- **Item = a torn paper scrap taped to the page**, not a card. Slight tilt (`--ic-tilt`), staggered vertical offsets, one of three tear polygons, wrapper has `drop-shadow`. Washi tape on top carries the category name in Caveat; tape color comes from a hash of the category (`tapeFor()`), so a category always gets the same color.
- **Status is a hand stamp**, tilted, bordered Caveat text (sage when fine, red for low or out, purple for over max). No pill.
- **Quantity is handwritten** (Caveat 38px) with a honey highlighter swipe. Cost and max sit on the right. The gauge is a dashed track with a hatched fill for low, critical and over states.
- **All six buttons are square torn scraps** (Restock cocoa, five small cream icon scraps). They must fit one row: 29px icon buttons, 4px gaps, or Archive gets clipped.
- **Small life, kept light:** paper speckle plus curled corner, photo gloss and vignette, glossy stripe on the tape, tape sways and stamp thumps on hover, buttons wiggle, and one entrance where the first 8 scraps settle onto the page. Only transforms, opacity and gradients; no blur, no animated shadows. `prefers-reduced-motion` turns all movement off.
- **Header is kept short** so more items show: title 29px, 44px icon, subtitle and the handwritten "57 of 57 in stock" on one line, then tabs, then the fill-in filters. Still three rows (never merge tabs and filters).
- **Right side stays as the original five sticky notes** (same butter, sage, peach and rose colors, red pin in the center). Only change: a **shredded bottom edge**, made with a `::before` paper layer clipped into stepped strips (`clip-path`), the note itself carries the `drop-shadow`, and `padding-bottom: 30px` so text clears the strips. The pin is a child, so the clip does not cut it off. Scoped to the Inventory page, so Menu and Waste notes are unchanged.

Not done yet: dark mode for this look, List view rows, and checking it in the live app with a real login.

## Menu management desktop: same taped scraps as Inventory (decided 2026-12-11)

Prototype: `docs/prototypes/menu-desktop-prototype.html`. Real code: `src/assets/css/admin/MenuJournal.css` (prefix `mj-`, scoped to `.nb-main`, loaded after `MenuNotebook.css`) and the desktop branch of `AdminMenuManagement.jsx`. The phone branch is untouched.

- Same three-row header as Inventory (honey scrap icon, tabs, fill-in "looking for / sorted by" blanks). Header buttons and the footer Previous / Next are torn scraps. The stock status ("1 out of stock", "low stock", "Menu ready") is a non-clickable torn scrap.
- **Item = taped scrap.** Tape carries the category (color from a hash, `menuTapeFor()`). The real product photo is cut with a torn edge. Price has a honey highlighter, sizes and stock are handwritten ("only 4 left"). Hand stamps: low stock, sold out, hidden, featured.
- **Available / hidden is a circled choice** (two handwritten words, pencil circle on the chosen one) instead of the round switch. It calls the same `toggleAvailability`.
- Buttons per scrap: Edit (cocoa torn) and Delete (small torn icon). The prototype also had a star to feature an item, but the real page has no handler for it (featured is set in the edit form), so it was left out.
- Right side keeps the four sticky notes (butter, sage, peach, rose) with a shredded bottom edge.

Not done: dark mode for this look, and it has not been checked in the live app with a real admin login (prototype and build only).

## Sizes step: taped input scraps and the profit sticky (decided 2026-12-11)

Prototype: `docs/prototypes/menu-sizes-profit-prototype.html`. Real code: `src/assets/css/admin/MenuSizesJournal.css` (prefix `ms-`, scoped under `.mb-sheet`, loaded after `MenuJournal.css`) and the Sizes step in `AdminMenuManagement.jsx` (`sizeProfitInfo`, `setSizeEntryMode`, `updateSizeTarget`). This is the first time the journal look is used inside the menu builder modal, so only this step has it; the other steps still use the plain boxed look.

**What it is.** Each size is one entry: input scraps and a circled choice on the left, a pinned sticky note with the profit on the right. The owner can type a price, or a profit, or a margin. We always save the price (profit or margin only compute it, rounded up to the next peso). The cost of each size is base cost x Portion x, taken from `sizeCostingsByIndex`.

- **Input = torn paper scrap, not a box.** No border. A `.ms-paper` layer is cut with one of three `clip-path` tear polygons (`--ms-tear-a/b/c`, picked by `:nth-child`), the wrapper carries `drop-shadow`, and each has a tiny tilt (-.4deg, .3deg, -.25deg). Paper has a faint ruled line and a speckle (two `radial-gradient` layers).
- **Each scrap has washi tape** on its edge, a different color per field (peach, butter, lilac, rose for a 4th). Tape straightens and lifts on focus. Leave about 12px between the label and the scrap so the tape never touches the label.
- **What you type is handwriting** (Caveat 700, 24px; the cup select 20px). The unit sign (₱, %) is Caveat amber. Labels above stay DM Sans 12px.
- **Focus:** the paper turns honey (`#fff4d4`) and gets a 1px rose outline made of four `drop-shadow`s (a box outline would be clipped). Never use `box-shadow` or `border` on a torn scrap.
- **A scrap that is only computed** (profit or margin mode: the price is worked out) goes grey-cream (`#f6efe2`), and a Caveat line below says "price will be ₱94.00".
- **Choice of how to enter = circled words**, not a toggle or pills. A small DM Sans label ("I want to enter my") sits above three handwritten words: price, profit, margin. The chosen word gets the wobbly rose pencil circle. A dashed rule above it groups it with the fields.
- **Profit sticky note** (right column, 320px): same sticky-note recipe as the Inventory notes (pin, ruled lines, shredded bottom edge made by `clip-path` on `.ms-note`, `drop-shadow` on the wrapper, `padding-bottom: 38px`, tilt 1.4deg). The color is the status: sage `#d6e8c8` healthy (margin 30% or more), butter `#f7e3a0` thin (under 30%), pink `#f4c4c0` losing money (price at or below cost), cream `#f1e8d8` empty (no ingredients yet, so no cost). Content: "costs ₱X" (Caveat amber), a hand stamp for the status, "you keep" + the profit in Playfair with a honey highlighter (red when losing), a Caveat sentence ("About 65 out of every 100 pesos is yours."), and a dashed gauge. The stamp thumps in once when the status changes (React `key` restarts the animation).
- **Empty state is honest.** With no ingredients the note shows only "Add ingredients to see your real profit." Never show a fake profit.
- **Remove = torn pink scrap** with a rose highlighter swipe behind the words, a small hand-drawn × box and red Caveat text ("remove this size"). It sits at the bottom of the left column so it lines up with the bottom of the note. Hover straightens it; press drops it 2px.
- **Alignment lesson:** the sticky note is taller than the fields, so the left column is a flex column with `align-self: stretch` and the remove button has `margin-top: auto`. Do not stretch a grid row and let the content float; the first try left a big empty gap.
- **Phones:** under 820px the note goes below the fields (max 340px); under 560px the name takes a full row and price and portion share the next one.
- **Motion:** only the stamp thump, tape lift and button hover. `prefers-reduced-motion` turns all of it off.

Not done: dark mode, and it has not been checked in the live app with a real admin login (prototype and a clean build only). Profit and margin modes compute the price when you type; if you change the ingredients later, the price does not move on its own (the note still shows the real profit).

## Reports > Stock right now: card-free list on one sheet (decided 2026-12-11)

Prototype: `docs/prototypes/report-stock-prototype.html` (add `?calm` to see the all-healthy state). Real code: the Stock section and `Stock*` helpers in `AdminReport.jsx`, and the "Stock" block of `src/assets/css/admin/ReportNotebook.css` (prefix `rps-`, tokens `--rps-*`, scoped under `.rp-stock-sec`; do not use `st-`, it already belongs to Staff roster and Settings).

- **Only items that need action get a taped scrap** (tape = category, hand stamp Low / Almost out / Out / Over max, handwritten quantity, hatched gauge, "to reach max" = max minus quantity). Healthy items are plain ruled lines. When nothing needs action it says "Everything is stocked up."
- **Everything else sits on one big torn sheet** (tilted, two tapes, speckle). Only its list scrolls (`max-height: min(520px, 70vh)`); the title and the "view as list / grid" circled choice stay put. Default sort is category, which adds sticky handwritten group headings.
- **List view** has handwritten column captions (item, in stock, maximum, how full) and dashed row lines. **Grid view** uses compact entries split by dashed lines. No boxes in either.
- Summary numbers are written on the page between dashed dividers (no strip box). Filters are index tabs; sorting is a fill-in blank.

Not done: dark mode, and it has not been checked in the live app with a real admin login (lint and a clean build only).

## Reports > Stock changes and Orders: sticky notes (decided 2026-12-11)

The Stock changes log (Reports > History) is one butter sticky note: red pin, paper speckle, and a shredded bottom edge made the same way as the Inventory notes (`::before` paper clipped into stepped strips, `filter: drop-shadow` on the note, `padding-bottom: 54px`). Code: `.rph-log` block in `src/assets/css/admin/ReportNotebook.css` (prefix `rph-`) plus the `rph-pin` and `rph-blank-label` spans in `AdminReport.jsx`. The Orders log beside it uses the same note on peach paper (`.rph-orders`, status on tape: butter pending, lilac preparing, sage completed, rose cancelled, plus a "paid by ___" blank). **Both notes have a fixed height** (`min(700px, 82vh)`, `min(760px, 88vh)` on phones): the header, filters and pager stay put and only the entries scroll (the list resets to the top on every page change).

- Filters are index tabs on a cocoa rule; the search is a fill-in blank ("looking for ___") on its own row.
- Each entry is a plain dashed line, no boxes. Date and amount are handwritten (Caveat). The type pill became **reason tape** with a zigzag end: sage for restock / added, lilac for used in orders, rose for waste, peach for the rest.
- Pager buttons are small torn paper scraps. The note is not tilted, on purpose: a long list of small text stays crisp and easy to read.
- Paper color is a lighter butter (`#fbecb4` to `#f8e6a0`) so long rows stay readable; the pure butter `#f7e3a0` is kept for tape and notes.

Not done: dark mode, and it has not been checked in the live app with a real admin login (a stand-in page that loads the real CSS only).

## Lanyard and soft extras (decided 2026-12-11)

Used on the Waste page for the three summary notes (Entries written, Wasted most, Taken back). Code: `src/components/admin/WasteLanyard.jsx` (prefix `wl-` on desktop, `wlc-` on phones) and the end of `WasteMobileNotebook.css`.

- **Ribbon lanyard:** a pink polka-dot ribbon (`#eebdc2` with cream dots) with dashed stitched edges and a swallowtail end, hanging from a gold clasp (SVG). Notes are pinned to it with gold rings. Use it when a few key numbers should feel like "worn" or "hung up" instead of sitting in a box.
- **Hanging sticky notes:** butter `#f7e3a0`, peach `#f8d2b4`, sage `#d6e8c8`. Each has a shredded bottom edge (`::before` paper layer with `clip-path`, the note carries the `drop-shadow`) and its own small tilt. Label in Caveat, number in Playfair with a light highlighter swipe.
- **Swing physics (desktop only):** the whole lanyard is a damped pendulum around the clasp, and each note has its own spring that lags behind it. Drag with the mouse, let go, it keeps its speed and settles. Drag is limited to about 24 degrees so it stays inside its column. The loop only runs while something is moving. Tune the constants at the top of `WasteLanyard.jsx`.
- **No physics on phones:** phones get a still strip: a short horizontal ribbon with three mini notes hanging side by side (`compact` mode). It must stay short so it never pushes the log down.
- **Blush-dot paper column:** the lanyard column is plain paper with faint pink polka dots and a soft rose glow, and the ruled lines are painted over there. Rule: a column with a hanging decoration has no ruled lines behind it.
- **Pressed daisies:** one white and one pink daisy with green stems, slightly tilted, tucked beside the notes (SVG, desktop only).
- **Twinkles and doodled heart:** small four-point stars in butter and rose that slowly pulse, and a rose pencil-outline heart. This is the only non-interactive motion; `prefers-reduced-motion` turns it off.
- **Keep it quiet:** these extras are decoration for one column. Do not repeat them on other columns of the same page.

Not done: dark mode for the lanyard and the dotted column, and the extras are not used on other pages yet.

## Checklist for a new page

1. Prototype in `docs/prototypes/` with the real tokens above. Check it at 400px wide.
2. Replace boxes with lines, blanks, tape and torn paper.
3. Pick the one memorable scrap. Keep everything else quiet.
4. Handwriting only for short words and numbers.
5. Label anything that could confuse.
6. Visible focus, 44px tap targets on phones, `prefers-reduced-motion` turns tilts and animations off.
7. Scope the CSS with a prefix (`rj-`, `wm-`, `nbi-`) so it cannot leak into other pages.

## Known gaps

- Dark mode is not done for the phone Inventory and Waste layouts or the new Restock dialog.
- The phone Inventory list view, bottom sheet and empty or loading states were never checked by eye.
- Nothing has been checked in the live app with a real login, only in prototypes and a static stand-in page.

# BCP design audit — response, motion, materials, typography, feedback

Read-only audit of the admin panel (`packages/admin-panel/src/`, state of 10.25.0).
All paths below are relative to that folder. No product code was changed.

**Method.** The shared styles and components were read in full (`index.css`,
`tailwind.config.ts`, `theme/`, `components/Modal`, `DetailPanel`, `EditPanel`, `Tabs`,
`SubNav`, `SaveBar`, `ConfirmDialog`, `Toggle`, `DataTable`, `Sidebar`, `TopBar`,
`hooks/usePointerDrag`, `lib/displayScale`), then the large pages were sampled with
searches over all 35 pages. The panel was also opened in the browser against the mock
API (dev configurations `bcp-mock` + `bcp`): dashboard and mailbox list, dark theme,
default display size. The edit panel could not be looked at there — see "Follow-ups".

**Rule areas used as the checklist:** response, direct manipulation, interruptible
motion, spatial consistency, materials and depth, reduced motion / transparency /
contrast, typography, feedback and foundations.

**States:** kept · partly · not kept.
**Sizes:** small = one shared file or a few lines · medium = one shared component plus
its callers · large = touches most pages.

---

## Summary

The panel is a calm, static interface. It has almost no motion: no motion library, no
`@keyframes`, only colour transitions and the loading spinner. That makes it
interruptible by construction and safe for reduced motion, and the semantic colour
tokens, focus rings, keyboard paths and the single confirmation dialog are solid.

What it lacks is the layer that makes it feel responsive and placed: only the `.btn`
classes answer a press, overlays appear and vanish without any path, the text is very
small at the default size, the root size ignores the browser's text-size setting,
validation mostly happens by a disabled button or a toast, and there is no undo.

| Area | State |
|---|---|
| 1 Response | partly |
| 2 Motion and spatial consistency | partly |
| 3 Reduced motion / transparency / contrast | partly |
| 4 Materials and depth | partly |
| 5 Typography | partly |
| 6 Feedback and foundations | partly |
| 7 Drag interactions | partly |

---

## 1. Response

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Buttons answer on press, at once | kept for `.btn-*` | `index.css:53-56` (`active:scale-95`, 150 ms ease-out), `index.css:59,68` (`active:bg-*`), `index.css:70` (`.btn-icon` `active:bg-surface-3`) | — | — |
| Every pressable control has a pressed state | not kept | 366 `<button>` in `.tsx`, 174 use a `.btn-*` class; about 200 class strings have `hover:` but neither `.btn-*` nor `active:`. Examples: profile trigger `components/TopBar.tsx:149`, language / save / sign-out in the profile menu `TopBar.tsx:189,202,241`, widget buttons `pages/DashboardPage.tsx:268-270`, sort header `components/DataTable.tsx:219`, clear search `DataTable.tsx:174`, edit-panel tabs `components/EditPanel.tsx:108`, sub-navigation `components/SubNav.tsx:51-70`, secondary and ghost buttons have scale only, no pressed colour (`index.css:61-66`) | Add a pressed colour to `.btn-secondary` / `.btn-ghost`; add a `.pressable` helper (or `active:bg-surface-3`) and apply it to tabs, sub-navigation, menu rows, sort headers | medium |
| Rows and tabs answer on press | partly | Sidebar links `components/Sidebar.tsx:36`, table rows with a detail action `DataTable.tsx:261`, page tabs `components/Tabs.tsx:47-48` have `active:`; edit-panel tabs, sub-navigation, sender-list tabs (`components/SenderListsSection.tsx:122`), protection tabs (`pages/ProtectionPage.tsx:659`) do not | Same helper as above | small |
| Switch answers on press | partly | `components/Toggle.tsx:27` only `active:opacity-90`; the knob moves after release | Stretch or nudge the knob on press | small |
| No artificial delay on the input path | kept | No tap delay, no transition wait before an action. Two 300 ms debounces exist only for server-side search requests (`pages/DomainsPage.tsx:628-630`, `pages/MfaPolicyPage.tsx:140-141`); the typed text shows at once. Client-side table search filters on every key (`DataTable.tsx:167`) | — | — |
| Press scale feels natural | partly | `active:scale-95` on every button size (`index.css:55`); on a wide primary button 5 % is a visible jump, the usual value is 0.97 | `scale-[0.97]`, duration 100 ms | small |

## 2. Motion and spatial consistency

Inventory: 78 × `transition-colors`, 7 × `transition-all` (progress bars and two tiles:
`pages/BackupsPage.tsx:359`, `pages/DashboardPage.tsx:213,805`, `pages/MailboxesPage.tsx:107,366`,
`pages/QueuesPage.tsx:413`, `pages/SmtpConfigPage.tsx:494`), 2 × `transition-transform`
(`Toggle.tsx:32`, disclosure chevron `pages/BrandingPage.tsx:386`), 1 × `transition-opacity`,
89 × `animate-spin`. No `@keyframes`, no motion or spring library (`package.json`), no
`transform-origin`.

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Motion never locks out input | kept | Nothing animates long enough to block; every overlay mounts and unmounts in one frame (`components/Modal.tsx:83-104`) | — | — |
| Interruptible, starts from the current value | kept (trivially) | Only CSS colour / width / knob transitions, all of which retarget from the current value | Keep this property when adding motion: use transitions, not keyframes, for anything the user can reverse | — |
| Enter and exit use the same path | not kept | No path at all: the right-hand edit panel (`components/EditPanel.tsx:81-87`), the quarantine drawer (`pages/QuarantinePage.tsx:102`), dialogs (`Modal.tsx:39-40`), the confirmation (`components/ConfirmDialog.tsx:21-25`) and the detail pane (`components/DetailPanel.tsx:42`) pop in and out | One shared enter / exit in `Modal`: drawer slides 16–24 px from the right with a fade, dialog fades with a 0.98 scale, both about 180 ms, exit the reverse; scrim fades. Needs a short unmount delay in `Modal` only | medium |
| Menus and popovers open from their trigger | not kept | Profile menu `TopBar.tsx:163`, role menu `pages/RbacPage.tsx:102`, widget settings `pages/DashboardPage.tsx:263`: absolutely placed under the trigger, no origin, no transition | `origin-top-right` plus a 120 ms scale 0.96 → 1 and fade, in one shared popover class | small |
| The detail pane keeps the list stable | partly | The pane takes 24 rem out of the row when it opens (`DetailPanel.tsx:42`), so the table reflows in one frame | Animate the width, or reserve the column while a list page has a detail pane | medium |
| Width transitions do not animate layout | partly | `transition-all` on progress bars animates `width` (list above) | `transition-[width]` at least; a `scaleX` transform where the bar is a plain fill | small |
| Theme change is eased | not kept | The class flips at once (`TopBar.tsx:104-109`, `main.tsx:99-103`) | 150 ms colour transition on `html` during the switch only | small |

## 3. Reduced motion, reduced transparency, higher contrast

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Reduced motion is respected | kept | Global rule sets animation and transition time to 0.01 ms (`index.css:40-47`) | When enter / exit motion is added (area 2), give it a short opacity cross-fade under this query instead of the global cut, and keep the spinner as a static "loading" text or icon | small |
| The loading spinner has a non-moving equivalent | partly | With the rule above the 89 spinners freeze after one turn and look stuck; only some have a text next to them (`DataTable.tsx:236-237` has an `sr-only` text only) | Show the loading text visibly when motion is reduced | small |
| Reduced transparency | kept (nothing to reduce) | No `backdrop-filter`, no translucent surface anywhere; the only alpha is the scrim | Add the query together with any translucent chrome (area 4) | — |
| Higher contrast | not kept | No `prefers-contrast` and no `forced-colors` rule in `index.css`, `tokens.css` or the Tailwind config. Decorative separators use `--line`, which is below 3:1 by design (`theme/tailwind-colors.ts` comment: "decorative separators") | `@media (prefers-contrast: more)`: map `--line` to `--line-strong`, `--fg-subtle` to `--fg-muted`, scrim to 60 %; `@media (forced-colors: active)`: keep borders on cards, switch and selected rows | small |

## 4. Materials and depth

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Modal task = surface plus dimming scrim | kept | 22 × `bg-scrim/40`, one stronger scrim for the restart wait (`components/ServerRestartCard.tsx:214`) | — | — |
| Parallel panel has no scrim | kept | `DetailPanel` is not modal and leaves the list usable (`DetailPanel.tsx:15-21,42`) | — | — |
| Scrim strength is one value | partly | The same `fixed inset-0 … bg-scrim/40` string is repeated in 20 callers (`pages/RetentionPage.tsx:121,230,517,628,783`, `pages/SharedMailboxesPage.tsx:266,519`, …); three leave out the edge padding (`pages/DomainsPage.tsx:276`, `pages/ServicesPage.tsx:95`) | Drop the per-caller `overlayClassName`; `Modal` gets `variant="dialog" \| "drawer"` | medium |
| Bigger surfaces read as thicker | partly | Six shadow steps without a rule: 16 × `shadow-2xl`, 9 × `shadow-xl`, 4 × `shadow-lg`, 1 × `shadow-md`, 3 × `shadow-sm`, 5 × `shadow`. The small confirmation uses `shadow-xl` (`ConfirmDialog.tsx:25`), other dialogs `shadow-2xl` (`Modal.tsx:39`), menus `shadow-xl`, the save bar `shadow-lg` (`SaveBar.tsx:28`). Shadows are plain black and barely visible in the dark theme | Three elevation tokens in `tokens.css` (menu, bar, dialog) with a dark-theme value each (lighter surface plus a 1 px light top edge) | medium |
| Floating chrome is a layer, content scrolls under it | not kept (by design) | Top bar and sidebar are opaque strips outside the scroll area (`TopBar.tsx:119`, `Sidebar.tsx:78`, `main.tsx` layout: `flex-1 overflow-y-auto` on `main` only). The save bar is the one sticky element over content and is opaque (`SaveBar.tsx:28`) | Optional and low value for an admin tool. If wanted: make only the save bar translucent with a blur, with solid fallbacks for reduced transparency and higher contrast | small |
| Scroll edge instead of a hard divider | not kept | 1 px `border-b` under the top bar (`TopBar.tsx:119`), the panel header and tab strip (`EditPanel.tsx:89,98`), the sticky table head in the restore list (`pages/BackupsPage.tsx:641`). The edit panel body scrolls under its header with no cue that content is hidden above | Show the header shadow or divider only while the body is scrolled (`scroll-timeline` or a one-line sentinel) | small |
| Surfaces materialise instead of popping | not kept | See area 2 | See area 2 | — |

## 5. Typography

Measured in the browser at the default display size: root 14 px; page title 17.5 px,
letter-spacing −0.44 px, line-height 21.9 px; `text-xs` 10.5 px, letter-spacing normal,
line-height 14 px; default button height 30 px; icon button 26.5 px square.

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Sizes in `rem`, layout scales with text | kept | Tailwind `rem` classes throughout; only 12 arbitrary px values (`translate-x-[22px]` in `Toggle.tsx:32`, a few `min-w-` / `max-w-[…px]`) and chart tick sizes in px (`pages/DashboardPage.tsx:767-768,824-828`) | Convert the switch knob offset and the chart tick sizes to `rem` so they follow the display size | small |
| The user's text-size setting is respected | not kept | `html { font-size: 14px }` (`index.css:21`) and `applyScale` writes px (`lib/displayScale.ts:22,61`). A browser set to larger text has no effect; only the panel's own three steps do | Express the steps as percentages of the browser default (87.5 % / 98.4 % / 109.4 %), same look at a 16 px default | small |
| Small text stays legible | not kept | `text-xs` is used 1111 times (527 × `text-sm`) and renders at 10.5 px at the default size; about 700 of those are also muted or subtle colour. Column heads, badges, hints, field labels (`index.css:91`) are all this size | Raise the default step (15 px root gives 11.25 / 13.1 px) or move labels, hints and table heads from `text-xs` to `text-sm`. This changes density on every page — decide the direction first | large |
| Tracking is size-specific | partly | Large numbers and titles are tightened (`components/PageHeader.tsx:30`, `pages/DashboardPage.tsx:164,192,652,709`, `pages/ComplianceInfoPage.tsx:55`). Small text has no positive tracking; section titles (`text-base`, `text-lg`) have none either | `letter-spacing: 0.01em` on `text-xs` in one base rule; nothing else needed | small |
| Leading follows size | kept | Tight on large figures (`leading-tight`, `leading-none`), Tailwind defaults elsewhere | — | — |
| No uppercase tracked labels | kept | One `uppercase` (file format column, `pages/BackupsPage.tsx:347`); `tracking-wider` / `tracking-widest` only on one-time-code inputs (`components/MfaChallengeForm.tsx:173`, `components/TotpSetupCard.tsx:105`). Group labels are sentence case (`Sidebar.tsx:82`, `SubNav.tsx:47`) | — | — |
| Hierarchy from weight + size + leading | partly | The page title is `text-xl` = 17.5 px, only one step above card titles (`text-base`, 14 px, `DetailPanel.tsx:49`, `EditPanel.tsx:91`); hierarchy rests mostly on weight | Follows from the size decision above | — |
| Platform font first | partly | One named platform font ahead of `system-ui` (`index.css:15`); on other systems `system-ui` applies. No numeric-figure setting for tables, `tabular-nums` only on the dashboard | `font-variant-numeric: tabular-nums` on table cells with numbers | small |

## 6. Feedback and foundations

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Status feedback | kept | `role="status"` 39 ×, live regions 7 ×, unsaved count in the save bar (`SaveBar.tsx:31-33`), unsaved dot per tab (`EditPanel.tsx:111-112`), read-only banner (`main.tsx`), progress bars, `aria-busy` on tables (`DataTable.tsx:195`) | — | — |
| Completion feedback | kept | 134 success toasts, 3 s, top right (`main.tsx:345`) | — | — |
| Warning feedback | kept | Warning banners and the single confirmation dialog (`components/ConfirmDialog.tsx`); leaving with unsaved changes asks first (`Sidebar.tsx:55-61`, `SubNav.tsx:36-41`, `EditPanel.tsx:66-70`) | — | — |
| Error feedback stays where the error is | partly | Pages show 127 errors as a toast and 26 inline (`role="alert"`). A toast disappears after 3 s and is far from the field, e.g. all mailbox actions (`pages/MailboxesPage.tsx:193-294`). The error boundary prints a stack trace in a fixed language (`main.tsx:129-146`) | Errors of a form go next to its submit button (as `SaveBar.tsx:29` already does); toasts stay for background actions; error toasts stay until dismissed | medium |
| Validation is inline, not on submit | not kept | `aria-invalid` exists in one page only (`pages/BrandingPage.tsx`). The usual pattern is a disabled submit with no reason, e.g. `disabled={!form.email \|\| !form.password \|\| form.password.length < 8 \|\| …}` (`MailboxesPage.tsx:708`, also `:753,813`) — the user cannot see which field is missing | A small `Field` wrapper (label, hint, error, `aria-invalid`, `aria-describedby`) that validates on blur; the submit stays enabled and points to the first error | large |
| Confirmation only for destructive or irreversible actions | kept | 60 confirmations, sampled: delete, disable, revoke, discard, flush, role change that ends sessions, restore over existing data. Two non-destructive ones use the neutral tone (`pages/DomainsPage.tsx:378,395`). No native dialogs left | — | — |
| Undo where possible | not kept | No undo anywhere; every removal is a confirmation. Candidates that are cheap to reverse: remove alias, remove sender-list entry, remove permission or delegate, remove a blocked address, disable a mailbox | Replace the confirmation by "removed · Undo" in the toast for these reversible removals (re-create on undo); keep the dialog for real deletion | medium |
| Wayfinding: where am I | kept | Active sidebar item with accent edge (`Sidebar.tsx:36`), page title equals the sidebar label (`PageHeader.tsx:13-14`, `lib/navMap.ts`), `aria-current` on sub-navigation and rows | — | — |
| Wayfinding: how do I get out | kept | Escape and a close button top right on every overlay (`Modal.tsx:61-65`, `DetailPanel.tsx:44,54`, `EditPanel.tsx:93`), focus returns to the trigger | The widget settings popover closes on an outside click only, not on Escape (`DashboardPage.tsx:243-249`): use `usePopoverDismiss` | small |
| Wayfinding survives a reload | partly | The open tab, sub-section, detail pane and edit panel are component state, not in the address; a reload or a shared link lands on the first tab (`pages/BackupsPage.tsx:159`, `EditPanel.tsx:56`) | Put the tab and the opened item into the query string | medium |
| Specific labels in the navigation | kept | Items are named for their content (`lib/navMap.ts:14-78`). Only "Info" at the end of the compliance group is vague (`navMap.ts:78`) | Rename to what it shows (version and licences) | small |
| The same control looks and behaves the same | partly | Three tab styles: `Tabs.tsx:47` (medium weight, press state, transition), `EditPanel.tsx:108` (normal weight, none), hand-made tab rows in `SenderListsSection.tsx:119-122` and `ProtectionPage.tsx:659`. `PageHeader` is on 31 of 35 pages (the rest are login-type pages), `SaveBar` on 16, `DataTable` on 12. The language choice needs a save button while the display size next to it applies at once (`TopBar.tsx:200-205` vs `:208-236`) | `EditPanel` and the two hand-made rows use the `Tabs` button style; language applies at once like the display size | small |
| Controls are easy to hit | partly | Icon buttons are 26.5 px square, the grip handle 14–16 px (`DashboardPage.tsx:297-300,393`), clear-search 12 px icon without padding (`DataTable.tsx:173-176`) | `.btn-icon` padding to reach 32 px; padding on the grip and clear buttons | small |
| Loading does not shift the layout | partly | No skeletons; a centred spinner row replaces the table body (`DataTable.tsx:234-239`), so the height jumps when data arrives | Keep the previous rows dimmed while refetching; fixed-height placeholder on first load | medium |

## 7. Drag interactions

Only the dashboard has drags: the cards and the list in the widget settings, both through
`hooks/usePointerDrag.ts`. There are no resize handles in the panel.

| Rule | State | Evidence | Proposed fix | Size |
|---|---|---|---|---|
| Pointer events with capture | kept | `usePointerDrag.ts:60`, reset on cancel, lost capture and Escape (`:80,95-96`) | — | — |
| 1:1 tracking | kept for cards | The lifted card is translated by the pointer delta on every move, transition off (`usePointerDrag.ts:75,83`) | — | — |
| Grab offset respected | kept | The delta is measured from the press point (`usePointerDrag.ts:61,66-67`), so the card stays under the finger where it was grabbed | — | — |
| Movement threshold before a drag | kept | 4 px (`usePointerDrag.ts:4,69`); a click on the grip stays a click | — | — |
| Keyboard equivalent | kept | Arrow keys move the card and announce the position (`DashboardPage.tsx:374-386`, `:285-292`) | — | — |
| The settings list follows the pointer | not kept | No `liftEl` there (`DashboardPage.tsx:234-239`): the row only fades to 40 % and a line marks the target (`:279-282`); nothing moves with the pointer | Pass the row as `liftEl` | small |
| Release continues the motion | not kept | On pointer-up the transform is cleared in the same frame and the grid re-renders (`usePointerDrag.ts:48-51,90-93`): the card jumps to its slot, or back to its origin when dropped outside | Animate from the release position to the new slot (measure before and after, one 200 ms transform transition); same for the cancel path | medium |
| The layout shows the result during the drag | not kept | The target card only gets a ring (`DashboardPage.tsx:366-368`); the other cards do not make room | Reorder live while dragging (cards shift as the pointer passes them) | medium |
| The handle is discoverable | partly | The grip is hidden until hover or focus (`DashboardPage.tsx:393-395`), shown on touch devices | Leave; the settings list is the visible second path | — |

---

## The ten changes that matter most

Ranked by effect for the admin per unit of work. PATCH = visual or behavioural fix
without a new function; MINOR = new behaviour or a new setting.

| # | Change | Why | Size | SemVer |
|---|---|---|---|---|
| 1 | Readable small text: raise the 10.5 px label size (default step or `text-xs` → `text-sm` for labels, hints, table heads) | 1111 uses; the largest single legibility problem | large | PATCH |
| 2 | Root size as a percentage of the browser default instead of fixed px | The browser's text-size setting is ignored today | small | PATCH |
| 3 | Pressed state on every pressable control (tabs, sub-navigation, menu rows, sort headers, secondary and ghost buttons); press scale 0.97 | About half of the buttons give no answer on press | medium | PATCH |
| 4 | Inline field validation with a shared `Field` wrapper; submit no longer silently disabled | The user cannot see which field blocks the form | large | MINOR |
| 5 | Form errors next to the form; error toasts stay until dismissed | 127 errors vanish after 3 s away from their cause | medium | PATCH |
| 6 | One enter / exit path for drawer, dialog and menus in `Modal` and a shared popover class, with a cross-fade under reduced motion | Overlays have no origin and no path; menus do not open from their trigger | medium | PATCH |
| 7 | Higher-contrast and forced-colours rules in `tokens.css` / `index.css` | No support today; a few lines on top of the existing tokens | small | PATCH |
| 8 | Undo instead of a confirmation for reversible removals (alias, sender-list entry, permission, blocked address) | Fewer dialogs to click through, slips are forgiven | medium | MINOR |
| 9 | One tab style and one overlay variant: `EditPanel` and hand-made tab rows use the `Tabs` style; `Modal` variants replace 20 repeated overlay strings; three elevation tokens | Same control, same look; removes drift between pages | medium | PATCH |
| 10 | Dashboard drag: settings row follows the pointer, cards settle into place on release, Escape closes the settings popover | The one direct-manipulation surface ends with a jump | medium | PATCH |

**Built after the audit (uncommitted, PATCH):** 1 — `text-xs` 12 px and `text-sm` 13 px at
the default size (`tailwind.config.ts`), sidebar 14 rem wide; 2 — root size 87.5 % and the
display-size steps as percentages (`index.css`, `lib/displayScale.ts`); 3 — pressed colour
on secondary and ghost buttons, press scale 0.97 in 100 ms, and one base rule that dims
every other button, link and disclosure on press (`index.css`).

Not in the top ten, small and safe to batch with any of the above: tab and opened item
in the address (MINOR), language applies at once (PATCH), eased theme switch (PATCH),
`transition-[width]` on progress bars (PATCH), scroll-edge shadow in the edit panel
(PATCH), 32 px icon buttons (PATCH), visible loading text under reduced motion (PATCH),
rename the "Info" navigation item (PATCH).

Deliberately not proposed: translucent top bar and sidebar, spring physics, momentum or
rubber-band effects, sound or vibration. The panel has no gesture-driven surface besides
the dashboard drag, and an admin tool gains nothing from them.

## Follow-ups outside this audit

- The mock API (`dev/mock-api.mjs`) has no answer for the per-mailbox sign-in policy:
  opening the edit panel of a mailbox in the dev preview crashes in
  `components/MfaPolicyField.tsx:69` (`data.inherited` is undefined). Mock only; the
  component trusts the response shape.
- The error boundary (`main.tsx:129-146`) shows a stack trace and fixed-language text to
  the admin.

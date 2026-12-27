# UI guidelines for the VibeOps desktop app

Read this before changing anything under `app/`. It is short on purpose: every rule here exists because an agent once did the opposite and the work came back. Agents that are asked to change the UI follow it without being told; a plan or review that touches `app/` cites it.

## Stack, fixed

React 19, TanStack Router, TanStack Query, Tailwind 4 with the theme in `app/src/index.css`, `material-symbols-outlined` icons, `lucide-react` only where it is already imported. Tests are Vitest plus Testing Library with `apiFetch` mocked (see any `*.test.tsx` under `app/src/routes/`). No new dependencies, no CSS files besides `index.css`, no inline `style=` except the icon `fontVariationSettings` trick the sidebar already uses.

## Data access

`api.get/post/patch/del` from `app/src/lib/api.ts` return the response body directly. Never `res.data`, never `fetch` in a component. Server state lives in `useQuery`/`useMutation`; component state is for input fields and open/closed toggles only. Query keys are arrays that start with the screen name (`["forge", "runs", id]`). After a mutation, invalidate the key you changed, do not refetch by hand.

## Colours and type

Character: calm, exact, dependable, like a railway signal box. Theme tokens only, never hex or Tailwind palette colours (`green-*`, `red-*` and `amber-*` are redefined in `index.css`). One accent, signal amber (`primary-fixed-dim`): the main action, or "your turn". Green means passed, red means failed. Nothing else has a colour. No glow, gradients, glass or wide letter spacing.

Text: primary `text-on-surface`, secondary `text-on-surface-variant`, muted `text-outline`; headings are never amber. Page title 20 px 600, section title 15 px 600, text 14 px, meta 12 px. Mono only for ids, paths, numbers in tables and code.

One main button per view (`BTN_MAIN` in `app/src/lib/ui.ts`); every other button is `BTN`, text buttons only for Cancel-like actions; fields are `FIELD`. 4 px grid, rows of one list share one height, cards 12 px radius, controls 8 px, never a box in a box in a box. Selected means a raised surface (`bg-surface-container-highest`), not a coloured bar or tint. Hover changes background or text in 150 ms; nothing moves or pulses except a running state.

The four stops Plan, Work, Review, Promote are `StageTrack`: small in ticket rows, large on the board, a ticket and a run. Nowhere else. The chat's Graph view draws its own top-to-bottom SVG of steps and runs in `app/src/components/chat/TurnGraph.tsx` (column 0 is the agent, with one column to the right per helper agent and per Forge run) and does not use `StageTrack`. The Knowledge map (`app/src/components/knowledge/BrainMap.tsx`) is one SVG of our own in neutral theme colours without amber, and under 700 px and for screen readers the same content is a plain list. Every point of knowledge is a dot: a brain is its documents as dots in a circle, an open brain is one round cloud per kind (a sunflower, newest in the middle), drawn as one `<path>` per kind and age (30 days, 180 days, older: opacity 1, 0.6, 0.3), with no element and no listener per point; one pointer listener on the svg finds the point, hovering shows a small label, and from 4 times zoom the nearest names show. A click opens `EntryPanel.tsx` beside the map (below it under 1100 px) and the page is full width while the tab "Map" is open; the address keeps the place as `?brain=<id>&entry=<kind>:<ref>`. Only words and dots: no tiles, no icons beside words, no colour per kind; the chosen point alone has the accent colour. The brain page (`app/src/components/knowledge/BrainPage.tsx`) sits in the same side slot while no entry is chosen: words and numbers only, no tiles and no icons beside words, with one neutral SVG bar chart for 26-week growth.

## Layout

Screens are full-height flex shells (`h-full flex`) with panes that scroll themselves (`overflow-y-auto`); the body never scrolls. A left list pane is `w-80 border-r border-white/10`. Content does not get a `max-w-*` cap unless it is prose. Sections are separated by space and a hairline, not by cards. Groups inside a pane are `space-y-6`; rows inside a group `space-y-2`; rows 36 or 44 px with `rounded-lg`.

## Interaction

Anything clickable is a `<button type="button">` or a router `<Link>`, never a `div` with `onClick` unless the row pattern in `TicketListPane` is being reused verbatim. Buttons and icon-only controls carry `aria-label` or visible text. Disabled state is `disabled:opacity-50 disabled:cursor-not-allowed` plus a `title` that says why. Errors from the API are shown inline next to the control that caused them, in `text-error text-xs`, using `e.message` as returned; never `alert`, never `console.error` as the only surface. Long-running actions show their spinner on the control (`animate-spin` on the icon), not a global overlay. Right-click menus use `ContextMenu` from `app/src/components/ContextMenu.tsx`. A question before something is deleted or stopped is `ConfirmButton` or the `confirm` of a menu entry, never `window.confirm`: in the desktop window it returns a promise and so never asks. Every dialog and panel closes on Esc and gives the focus back.

Collapsible sections default closed, toggle with a `material-symbols-outlined` `expand_more` icon that rotates 180 degrees when open, and show their count in the heading.

## States

What waits for the person stands first on its page and says so. A ring turns only while something runs, never while the app waits for an answer. A sentence about a state goes when the state goes: an ended run is "Last run: Review, passed", a promoted build is in the project. A control has a visible name ("Work model: auto", not "Auto"). A list that is cut says so ("The newest 50 sessions"), and names that begin alike show the word that differs. An error names the next press, in the words of the place where it stands: a chat has a copy, no ticket and no sandbox.

## Copy

Sentence case, plain short words about VibeOps. No emojis, exclamation marks, all capitals, marketing words, or full stop after a label or a single short line. A status is shown through `statusLabel` (`in_progress` reads "In progress"). Priority "normal" is not shown. Never promise what the code does not do.

## Tests

Every behaviour change ships with a test in the screen's existing `*.test.tsx`, using the file's own `apiFetch` mock style. Assert on what the user sees (`screen.getByText`, `getByRole`, `getByLabelText`), not on class names. When a change adds a request, assert the exact path the mock received. Run `cd app && npx vitest run` and `npm run typecheck` before reporting; report the counts you saw, not counts you expect.

## What not to do

No new screens or routes for a feature that fits an existing pane. No new shared component until a second consumer exists. No refactor of neighbouring code in the same change. No `setTimeout` to wait for the DOM (the repo has a test that forbids it). No `localStorage` keys besides the ones exported from a `types.ts`.

## Aesthetics

The rules above are the visual direction. Do not add a second one.

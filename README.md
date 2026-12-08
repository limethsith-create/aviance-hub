# Aviance OS

> **No free trial, one way in (November 2026).** A client starts as a booking
> from the website's "Book a call" form; the owner marks it **Won** after the
> sales call (they become a client and get the onboarding email) or **Lost**.
> "+ Add a paying client yourself" stays. The Trials place, the waiting list,
> Day 30 and the decision page, the Test run, the Dialer and My stats (the
> owner's own cold email) are gone.

> **Alerts live in the hub (December 2026).** There are no phone alerts. Every
> alert shows on the Live screen ("Alerts today") and pops up on the laptop while
> the hub is open (Live › Laptop notifications).

The schema, the house rules and how every module is written: `SCHEMA.md`.

## The look (keep this in any change)

A working tool, not a template: an ink-dark sidebar (both themes), an off-white
page, white panels with 1px hairlines (no shadow on cards), small corners, dense
type, and one brand colour (the logo's red-orange) used for the primary button,
the active-nav marker and the focus ring. Shadows only on things that float
(menus, modals, toasts). Empty states are left-aligned: a bold line, what to do,
one button. Loading is skeleton bars, errors a red strip with "Try again".

**`theme.css` is the only place tokens are defined** (colours, radii, shadows,
type sizes, spacing). New screens use them, never raw values:
`--bg --surface --surface-2 --surface-3 --border --border-strong --text --muted
--brand --brand-hover --brand-ink --sidebar* --green/--amber/--red/--blue (+ -bg)
--r 8px --r-sm 6px --r-xs 4px --sh-lg --s1..--s7`. Older names (`--accent`,
`--border-soft`, `--muted-2`, `--field`, `--red-brand` …) still work: they point at
the new tokens. Dark = `body.dark` (Settings › Light or dark, and ⌘K) which also
sets `data-theme="dark"` on `<html>`; every token has a dark value.

- **Font:** `--font` is Inter, then the system UI font. `--mono` for ids.
- **Size:** nothing under **12px** (labels, uppercase, tracking .04em). Scale:
  `--fs-min` 12 · `--fs-small` 13 · `--fs-base` 14 (body, tables, inputs) ·
  `--fs-strong`/`--fs-h3` 16 · `--fs-h2` 20 · `--fs-title` 24 (page title,
  weight 650) · `--fs-num-lg` 28 (stats). Numbers use tabular figures.
- **Phones (≤860px):** one column, tab bar, 16px in every box (iPhone does not
  zoom), every tap target at least 44px (desktop buttons and inputs are 36px),
  toasts bottom-centre.
- **Contrast:** every text colour passes **WCAG AA, 4.5:1** on every background
  it sits on, in light and dark; chart marks 3:1. One chart series is `--brand`.
- **Colour means one thing:** brand = the main action, red = needs you (always
  with a word or icon), amber = waiting, green = done, blue = information.

`npm test` fails if any `font-size` drops below 12px, any other font family
appears, a weight outside 400-700 is used, capitals/letter-spacing appear outside
`theme.css`, a text pair drops below 4.5:1 or a chart mark below 3:1.

## Home Screen app

Aviance OS can still be added to a phone's Home Screen (Share → Add to Home
Screen); it then opens like an app.

The brand PNGs on the website have a transparent background (and a
transparent stripe under the red top). iOS paints transparency black on the
home screen, so Aviance OS's icons are the same cube flattened onto white.

## Running locally

Any static file server works (`npx serve .`, `python3 -m http.server`).
Sign-in needs the real Supabase project.

## Tests

```
npm run check && npm test   # the gate: syntax of every file, then node --test tests/*.test.mjs
```

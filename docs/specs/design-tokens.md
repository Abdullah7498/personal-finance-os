# Design Tokens & Visual System Specification

| | |
|---|---|
| **Status** | Active implementation: dual theme |
| **Theme** | Light, dark, or system preference; ink, paper, and jade |
| **Typography** | **Mona Sans** (SIL OFL 1.1, $0) with tabular lining figures (`tnum`) |
| **Related** | [architecture-decisions.md](architecture-decisions.md) (ADR-0025) · [data-model.md](data-model.md) (account/category color tokens) |

---

## 1. Visual identity & design principles

Personal Finance OS is a clear, composed finance app built from three hues: deep ink, paper, and jade. Light and dark modes shift the values of those hues while keeping their identity consistent. Jade marks actions and positive movement; labels, signs, and icons communicate transfers, warnings, and destructive actions without adding unrelated colors. Mona Sans and Lucide line icons keep numbers and controls consistent.

The original dark-only palette and review notes below are historical. The active palette is defined in `src/ui/tokens/colors.ts`; the theme preference is managed by `src/ui/theme/ThemeProvider.tsx` and can be set to Light, Dark, or System in Settings.

1. **Ink-led surfaces.** Deep blue-green ink anchors dark mode; paper and restrained ink tints create depth in both modes without gradients or heavy shadows.
2. **One memorable focal point.** Spend visual weight on the primary balance display (generous scale, tight tracking, tabular figures, quiet decimal treatment) and keep surrounding chrome restrained.
3. **Jade is the signature.** Jade appears on primary CTAs, positive inflows, and selected chart marks. Expense values remain neutral and use a true minus sign (`−`). Warnings, transfers, and destructive actions use neutral ink and explicit labels/icons.
4. **Discipline against generic dark-mode clichés.** No tracked-out ALL-CAPS eyebrows above headings, no glowing neon accents, no uniform SaaS card grids with identical radii, no middle-dot metadata strings, and no decorative `→` arrows appended to buttons.
5. **Restrained, tactile motion.** Motion answers touch (sheet springs, keypad haptics, chart scrub crosshair) rather than auto-animating every list item on mount. Respects OS Reduced Motion.

---

## 2. Color tokens

### Current light and dark palettes

| Role | Light | Dark |
|---|---|---|
| Canvas | `#F2F5F4` | `#101B24` |
| Surface | `#FFFFFF` | `#172631` |
| Raised surface | `#E8EEEC` | `#20323E` |
| Primary text | `#142934` | `#EDF3F2` |
| Secondary text | `#50636A` | `#B4C2C4` |
| Action | `#16785F` | `#54C7A2` |
| Income | `#16785F` | `#54C7A2` |
| Spending amount | `#142934` | `#EDF3F2` |

### Archived V1 palette (historical)

| Token | Hex | Role | Contrast vs `#000000` | Contrast vs `surface.1` |
|---|---|---|---|---|
| `bg.canvas` | `#000000` | Root screen canvas (AMOLED pixel-off) | 1.00 | — |
| `bg.surface.1` | `#101211` | Primary grouped containers, tab bar, bottom sheets | 1.12 | 1.00 |
| `bg.surface.2` | `#171A19` | Secondary elevated containers, input fields, chips | 1.20 | 1.07 |
| `bg.surface.3` | `#1F2321` | Pressed states, modal headers, segmented active thumb | 1.32 | 1.18 |
| `bg.surface.4` | `#282D2B` | Subtle tracks (progress bar background, chart grid) | 1.50 | 1.34 |
| `border.hairline` | `rgba(255, 255, 255, 0.08)` | Sparingly used 1px physical dividers (`StyleSheet.hairlineWidth`) inside lists and sheet top edges | — | — |
| `border.focus` | `#22C98B` | Active input / keypad focus ring | 9.80 | 8.77 |
| `text.primary` | `#F3F6F4` | Primary copy, expense amounts, headings | **19.30 (AAA)** | **17.28 (AAA)** |
| `text.secondary` | `#A7B0AC` | Supporting labels, account names, dates | **9.45 (AAA)** | **8.46 (AAA)** |
| `text.tertiary` | `#88918D` | Captions, axis labels, muted paisa suffix | **6.48 (AA)** | **5.80 (AA)** |
| `text.disabled` | `#4C5350` | Disabled controls only (never body text) | 2.66 | 2.38 |

### Archived V1 accent & semantic tokens

| Token | Hex | Role | Contrast |
|---|---|---|---|
| `accent.primary` | `#22C98B` | Primary CTA fill, income amounts (`+`), active tab, chart highlight | 9.80 on `#000000`; `text.onAccent` (`#04150E`) on `accent.primary` = **8.76 (AAA)** |
| `accent.hover` | `#52DCA6` | Active chart dot / high-emphasis positive highlight | 12.15 on `#000000` |
| `accent.pressed` | `#0FAF76` | Pressed primary CTA fill | 7.41 on `#000000` |
| `accent.subtle` | `rgba(34, 201, 139, 0.14)` | Selected chip / positive badge tint | — |
| `text.onAccent` | `#04150E` | High-contrast ink on emerald buttons | **8.76 on `accent.primary`** |
| `semantic.income` | `#22C98B` | Positive cash inflows (`+Rs 185,000`) | 9.80 on `#000000` |
| `semantic.expense` | `#F3F6F4` | Outflows (`−Rs 4,250`) — calm neutral ink | 19.30 on `#000000` |
| `semantic.transfer` | `#6FA8FF` | Account transfers (`⇄`) and sync info | 8.72 on `#000000` |
| `semantic.warning` | `#F5B94A` | Budget ≥ 80%, stale FX rate, pending sync conflicts | 11.92 on `#000000` |
| `semantic.danger` | `#FF7A6B` | Overspent (> 100%), destructive confirm, validation errors | 8.25 on `#000000` |
| `semantic.dangerSubtle` | `rgba(255, 122, 107, 0.14)` | Destructive badge / error banner fill | — |
| `semantic.warningSubtle` | `rgba(245, 185, 74, 0.14)` | Warning banner / conflict pill fill | — |
| `semantic.infoSubtle` | `rgba(111, 168, 255, 0.14)` | Transfer badge / sync notice fill | — |
| `scrim.modal` | `rgba(0, 0, 0, 0.72)` | Backdrop behind bottom sheets and dialogs | — |

### Archived V1 category, account & chart palette

Accounts, categories, and goals store these token keys (never raw hex values) in `color`, ensuring consistent contrast and future theme adaptability. All tokens exceed 4.6:1 contrast on `bg.surface.1`.

| Token key | Hex | Typical use |
|---|---|---|
| `chart.emerald` | `#22C98B` | Income, Savings, Primary series |
| `chart.teal` | `#3CC6D8` | Transport, Utilities |
| `chart.azure` | `#6FA8FF` | Transfers, Housing, Tech |
| `chart.iris` | `#9384FF` | Subscriptions, Education |
| `chart.orchid` | `#D07BEA` | Shopping, Lifestyle |
| `chart.rose` | `#FF7A93` | Health, Dining |
| `chart.amber` | `#F5B94A` | Groceries, Fuel |
| `chart.sand` | `#C9B79C` | Cash, Personal |
| `chart.other` | `#78817D` | Uncategorized / "Other" slice |

---

## 3. Typography

### 3.1 Typeface choice ($0, SIL OFL 1.1)
- **Single family:** **Mona Sans** (GitHub / Degarism Studio, Google Fonts, SIL OFL 1.1). Bundled as static OTF/TTF weights (`Regular 400`, `Medium 500`, `SemiBold 600`, `Bold 700`) via `expo-font` to guarantee identical rendering across Android and iOS without variable-font engine quirks on older Android versions.
- **Why Mona Sans:** Industrial grotesque clarity with crisp geometric numerals, generous open counters at small sizes, and native OpenType **tabular lining figures (`fontVariant: ['tabular-nums']`)** so every column of amounts aligns vertically without jitter during keypad input or chart scrubbing.
- **Future Urdu/RTL readiness:** Arabic/Urdu strings fall back cleanly to system Noto Sans Arabic / Noto Nastaliq Urdu without clipping line heights.

### 3.2 Type scale

| Token | Size | Line height | Weight | Tracking | OpenType / Usage |
|---|---|---|---|---|---|
| `type.balanceHero` | 40 | 46 | 600 (SemiBold) | −1.2 | `tabular-nums`. Dashboard net worth / primary balance |
| `type.balanceSection` | 28 | 34 | 600 (SemiBold) | −0.6 | `tabular-nums`. Account detail balance, keypad amount entry |
| `type.screenTitle` | 24 | 30 | 600 (SemiBold) | −0.4 | Top-level tab and detail screen headers |
| `type.sectionTitle` | 17 | 22 | 600 (SemiBold) | −0.2 | Group headers (sentence case, never ALL CAPS) |
| `type.amountRow` | 16 | 22 | 600 (SemiBold) | −0.1 | `tabular-nums`. Transaction list & account row figures |
| `type.body` | 15 | 21 | 400 (Regular) | 0 | Primary list titles, descriptions, settings rows |
| `type.bodyMedium` | 15 | 21 | 500 (Medium) | 0 | Interactive labels, buttons, segmented controls |
| `type.subhead` | 13 | 18 | 400 (Regular) | 0 | Secondary row metadata (account name, category, time) |
| `type.caption` | 12 | 16 | 500 (Medium) | +0.1 | Chart axis labels, badges, sync status chip |

### 3.3 Money formatting rules (visual)
- Currency symbol or code (`Rs ` or `PKR `) sits at 70% scale or `text.secondary` weight alongside hero balances so the digits lead.
- **PKR minor digits:** Stored exact (2 minor digits), hidden on display when `.00` (and optionally muted in `text.tertiary` when non-zero, per user setting).
- **Signs:** Always use true Unicode minus `−` (`U+2212`), never hyphen `-`. Inflows prefix `+` in `semantic.income`. Transfers show no `+`/`−` sign in summary lists (use `⇄` icon + `semantic.transfer`).
- **Privacy mode:** Replaces digits with `••••••` at the same line height so layouts never jump.

---

## 4. Spacing, layout & geometry

### 4.1 Spacing scale (4pt base grid)

| Token | Value (dp/pt) | Typical use |
|---|---|---|
| `space.1` | 4 | Tight icon-to-label gap, hairline breathing room |
| `space.2` | 8 | Inline chip gap, compact vertical stack |
| `space.3` | 12 | List row inner gap, small section offset |
| `space.4` | 16 | Standard screen horizontal gutter, card inner padding |
| `space.5` | 20 | Generous card padding, bottom-sheet content padding |
| `space.6` | 24 | Section-to-section vertical separation |
| `space.8` | 32 | Hero balance vertical breathing room |
| `space.10` | 40 | Empty-state vertical rhythm |

### 4.2 Border radius (hierarchy by container size)

| Token | Value | Use |
|---|---|---|
| `radius.xs` | 6 | Inline status badges, progress bar bars |
| `radius.sm` | 10 | Inputs, icon containers (36–40dp), segmented thumb |
| `radius.md` | 16 | Primary list groups, account tiles, chart panels |
| `radius.lg` | 24 | Bottom sheets (top corners), primary dialogs |
| `radius.pill` | 9999 | Primary CTA pills, filter chips, FAB |

### 4.3 Elevation & borders
- **Zero drop shadows** on `bg.canvas` and `bg.surface.1`–`bg.surface.2` (shadows are invisible on AMOLED black and muddy charcoal).
- Separation relies on background step contrast (`#000000` → `#101211` → `#171A19`).
- `border.hairline` (`rgba(255,255,255,0.08)`, `StyleSheet.hairlineWidth`) is used **only** for: (a) inset dividers between rows inside a grouped surface, (b) top edge of bottom sheets and floating tab bar, and (c) subtle outline on ghost/secondary buttons.

### 4.4 Touch targets & ergonomics
- Minimum interactive hit target: **48 × 48 dp** (Android Material & Apple HIG compliant).
- Primary capture actions ("Add transaction", amount keypad, save CTA) sit in the **lower thumb zone** so one-handed expense entry takes < 5 seconds.

---

## 5. Layout concepts (wireframes)

**Alignment:** Left-aligned headings and labels throughout; **right-aligned** tabular monetary amounts in every list and breakdown table so digits scan vertically down the right edge.

### Dashboard (`index.tsx`)
```text
+------------------------------------------+
|  [Sync dot]  Personal          [Eye] [+] |  <- minimal top bar, no heavy header
|                                          |
|  Total balance                           |  <- text.secondary (sentence case)
|  Rs 482,950                              |  <- type.balanceHero, Mona Sans tnum
|  +Rs 34,200 this month                   |  <- semantic.income
|                                          |
|  [ Spend ]  [ Transfer ]  [ Scan ]       |  <- 3 pill actions on surface.1
|                                          |
|  +-- Accounts (horizontal scroll) -----+ |
|  | [Meezan Bank]     [JazzCash]        | |  <- surface.1 cards, radius.md
|  | Rs 390,450        Rs 42,500         | |
|  +-------------------------------------+ |
|                                          |
|  +-- Cash flow · Dec ------------------+ |
|  |  In  Rs 210,000   Out  Rs 175,800   | |  <- Skia sparkline / bar, zero box clutter
|  |  ▁▂▄▃▆▅▇▄▃▅                         | |
|  +-------------------------------------+ |
|                                          |
|  Recent activity               See all   |
|  +-- surface.1 grouped list -----------+ |
|  | [icon] Imtiaz Super Market −Rs 6,420| |  <- right-aligned tnum
|  |        Groceries  Meezan            | |
|  | ----------------------------------- | |  <- inset hairline
|  | [icon] Salary             +Rs 210,000| | <- semantic.income
|  |        Income  Meezan               | |
|  +-------------------------------------+ |
|                                          |
|  [Home]  [Activity]  [Plan] [Insights][You]
+------------------------------------------+
```

### Quick Transaction Entry (`transaction/new.tsx` — modal sheet)
```text
+------------------------------------------+
|  [Expense]  [Income]  [Transfer]    [×]  |  <- segmented control on surface.2
|                                          |
|             Rs 1,250                     |  <- type.balanceSection, centered, tnum
|         PKR  (tap to switch FX)          |
|                                          |
|  [Meezan Bank v]   [Groceries v]   [Today]| <- compact pickers on surface.2
|  Add note or merchant...                 |
|                                          |
|  [  1  ]   [  2  ]   [  3  ]             |  <- custom tactile numeric keypad
|  [  4  ]   [  5  ]   [  6  ]             |     (no decimal/float bugs; direct
|  [  7  ]   [  8  ]   [  9  ]             |      minor-unit string builder!)
|  [  .  ]   [  0  ]   [  ⌫  ]             |
|                                          |
|  [           Save expense            ]   |  <- accent.primary pill, text.onAccent
+------------------------------------------+
```

---

## 6. Charts, icons, motion & widgets

### 6.1 Chart tokens (Skia + `victory-native`)
- **Canvas:** transparent over `bg.surface.1`.
- **Gridlines:** horizontal only, at most 3 ticks, `border.hairline` dashed (`[2, 4]`). No vertical gridlines, no outer chart box.
- **Line stroke:** `2.25 dp` smooth monotone curve, `accent.primary` (net worth / cash flow) with subtle vertical area fade (`rgba(34,201,139,0.18)` → `rgba(34,201,139,0.0)`).
- **Scrubbing:** drag anywhere on chart → vertical `1 dp` crosshair (`text.tertiary`), `8 dp` active dot (`accent.hover`) with `bg.surface.1` ring, haptic light tick on data-point crossing, and live tabular readout in the header above the chart (never an occluded tooltip under the finger).
- **Donut / category breakdown:** `14 dp` ring stroke, `2 dp` gap between segments, total spend centered inside the ring.

### 6.2 Iconography
- **Library:** `lucide-react-native` (ISC license, $0) — consistent `1.75 dp` stroke, rounded caps, `20 dp` in list rows / `22 dp` in tab bar / `16 dp` in chips.

### 6.3 Motion & haptics
- **Springs:** `motion.spring.snappy` (`damping: 22, stiffness: 280, mass: 0.8`) for sheets, segmented control, and toggles; `motion.spring.gentle` (`damping: 26, stiffness: 180, mass: 1`) for progress bars and chart transitions.
- **Durations (non-spring):** `fast: 140 ms`, `normal: 220 ms`, `slow: 320 ms`, easing `cubic-bezier(0.2, 0.8, 0.2, 1)`.
- **Reduced Motion:** When `AccessibilityInfo.isReduceMotionEnabled()` is true, replace springs with instant or 100 ms opacity fades.
- **Haptics (`expo-haptics`):** Selection feedback on keypad digits and chart scrub; light impact on transaction save; warning notification haptic on conflict/destructive confirm.

### 6.4 Home-screen widget tokens
- Background: `#101211` (`bg.surface.1`) with `16 dp` corner radius (matching OS widget rounding) and `border.hairline` outer stroke so it separates cleanly from dark wallpapers.
- Sizes (V1 Android): **2×2 Compact** (Total balance + quick-add tap target) and **4×2 Summary** (Total balance, month spend vs budget bar, quick-add + scan tap targets).
- Respects privacy mode (`••••••`) and clears immediately on sign-out.

---

## 7. Copywriting & UX voice

- **Plain, direct, sentence case.** Labels describe what the user sees ("Monthly spend", "Save expense", "Review 2 conflicts"), never system jargon ("SQLite outbox", "LWW merge", "JWT expired").
- **Active verbs, consistent pairing.** A button labelled "Save expense" confirms with "Expense saved". "Export encrypted backup" confirms with "Backup exported".
- **Calm, actionable errors.** Never apologize or stay vague. Example: *"Cloud sync is paused. Your changes are saved on this phone and will sync once the project wakes up."*
- **Empty states invite one clear action.** Example: *"No budgets yet. Set a monthly limit for groceries or bills to track your pace."*

---

## 8. Design self-critique (anti-default check)

Before finalizing these tokens, we audited the system against common generated dark-fintech clichés:
1. **Risk:** Near-black + green accent can look like a generic crypto dashboard.
   - **Revision made:** Switched from neon/acid green (`#00FF88`) to a controlled, deeper jewel emerald (`#22C98B`) paired with mineral-tinted charcoal (`#101211`) on true `#000000`, and kept expenses in calm off-white (`#F3F6F4`) rather than red/green ticker-tape noise.
2. **Risk:** Identical rounded cards everywhere flatten visual hierarchy.
   - **Revision made:** The hero balance floats directly on the `#000000` canvas with no enclosing card; only grouped lists and analytical panels take `bg.surface.1`.
3. **Risk:** Low-contrast muted grey text fails legibility on AMOLED outdoors.
   - **Revision made:** Raised `text.tertiary` from `#7A837F` to `#88918D` after contrast calculation so captions stay ≥ 5.8:1 on `surface.1` and ≥ 6.4:1 on `#000000`.

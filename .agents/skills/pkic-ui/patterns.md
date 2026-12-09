# Pattern catalog

Each entry is the full anatomy of a control. The gallery id renders it (`pnpm gallery:shot <id>`). Popups share placement through `assets/ts/ui/popup-placement.ts` (`usePopupPlacement`): fixed position, 4px gap, flip only when the preferred side lacks room and the other has it, 8px viewport margin, follows the trigger on scroll, top layer above sticky headers.

## Reaction picker (`reaction-picker`)

- Use: `assets/ts/live-session/ReactionPicker.tsx` with `LIVE_CHAT_REACTIONS` (`assets/shared/live-chat-policy.ts`). The row is the shared `ReactionToolbar`.
- Shape: one horizontal row of emoji buttons in a popover, `role="toolbar"`, each a toggle (`aria-pressed`). Never a vertical menu, never icon-only items in `Menu`. Reference: Slack, Teams, WhatsApp, GitHub.
- Placement: above the trigger, right edges aligned (`side: "top", align: "end"`); below only without room. The trigger sits beside the message's ellipsis menu.
- Dismissal: Escape (focus back to the trigger), outside click, Tab, or choosing a reaction.
- Keyboard: focus moves to the first emoji on open; Left/Right wrap, Home/End.

## Reaction bar (`reaction-bar`)

- Use: `assets/ts/live-session/SessionReactions.tsx` (`LiveReactionBar`) with `LIVE_REACTIONS` (`assets/shared/live-session-policy.ts`), on the shared `ReactionToolbar`. Wherever attendees watch a session: under the virtual room's player and in the session's details.
- Shape: the same row of emoji as the picker, in place rather than in a popover, `role="toolbar"` named "React to this session". Each press sends one reaction; no `aria-pressed`. Reference: YouTube and Facebook Live, Zoom and Teams reactions.
- Feedback: none on an ordinary press; the reaction floats on the outputs an operator turned reactions on for. At the room's allowance the bar stops sending and says so in a quiet status line beside it, never an alert or toast, until the window passes. Shown only while the session's room takes reactions.
- Keyboard: one tab stop; Left/Right wrap, Home/End; Enter/Space send.

## Star rating (`session-rating`)

- Use: `assets/ts/ui/StarRating.tsx`. A session's rating is `LiveRatingCard` among its questions and `LiveRatingDialog` as it ends (`assets/ts/live-session`).
- Shape: five stars in a row, filled up to the chosen one, as one radio group with a 44px target per star. `large` with the ends named ("Poor", "Excellent") where it is the only thing asked. Reference: app stores, Google Maps, Airbnb.
- Feedback: a tap is the whole answer and sends at once; the stars stay to be changed. A follow-up question is optional, in the same place, after the stars.
- Keyboard: one tab stop; arrow keys choose.

## Survey questions (`survey-questions`, results `survey-results`)

- Use: form fields, never a hand-built page. `nps` is the 0 to 10 scale and `segments` a choice of a few short words (`assets/ts/ui/SegmentedChoice.tsx`); `rating_stars` is the star rating, without boxes; `chips` picks several from a list of words (`assets/ts/ui/ChipChoice.tsx`). `scaleEnds` names the lowest and highest score.
- Together: neighboring questions with the same `block` heading are one named group, one line each: the name beside the answer, above it when narrow. Each line stays a question of its own, so it has its own answer, condition and statistics. Reference: Google Forms and Typeform grids.
- Condition: `showWhen.answer` asks a question only after given answers to an earlier one. It joins and leaves in place.
- Results: a comparable block is one table (`FormBlockStats`): averages for scores, shares for choices. A 0 to 10 question also says its recommendation score.
- Keyboard: each scale or choice is one tab stop, arrow keys choose; each chip is a checkbox.

## Layout picker (`content-layout`)

- Use: `ContentLayoutPicker` in the Markdown editor, with `LayoutSizeGrid` for card/grid/table dimensions. Reference: the insertion palettes in Word and Google Docs.
- Shape: one labeled Layout toolbar trigger opens a compact, nonmodal palette. Text columns offer illustrated 1–4 choices and Automatic. Grid and Cards use a size matrix; Bento offers illustrated presets. Table opens the same matrix with table limits. Do not add separate toolbar buttons per layout type or put sizing cells in a Menu.
- Placement: below the trigger, aligned to its start, through `usePopupPlacement` with top-layer placement; flip and clamp to the phone viewport.
- Dismissal: choosing a size applies immediately; Escape and Close return focus to the trigger; outside click or focus leaving closes without stealing focus.
- Keyboard: focus enters the first choice. Matrix arrows move by cell, Home/End move to row edges, Ctrl+Home/End move to matrix corners; Enter/Space select. Tab follows normal controls. Edit layout reuses this palette, marks the current choice, and preserves all authored children.

## Menu (`menu`)

- Use: `assets/ts/ui/Menu.tsx` (`MenuItem`: `danger`, `disabled`, `checked`, `multiple`, `keepOpen`, `separatorBefore`, `children` for a submenu). Row ends: `RowActions`. Create command: `SplitButton`.
- Shape: the ellipsis trigger is square and as tall as a text button beside it at either density (`variant="icon"`) or labeled trigger (`variant="plain"`); a vertical list of text items. Disabled items stay visible. Destructive items last, after a separator, in the danger tone.
- Placement: below the trigger; `align="end"` at a row or panel end. Desktop submenus adjoin their parent panel, keep the active parent highlighted, and open toward available viewport space. On phones, show one panel at a time with a Back item and the current submenu heading.
- Dismissal: Escape (focus back to the trigger; in a submenu one level back), outside click, Tab, or selecting an item (unless `keepOpen`).
- Keyboard: Enter/Space/ArrowDown open on the first item, ArrowUp on the last; arrows wrap and skip disabled items; Home/End; ArrowRight opens a submenu, ArrowLeft returns.

## Authored-content editor (`content-editor`)

- Use: one sticky formatting toolbar in `MarkdownEditor`, `EditorContextMenu`, and the canonical builders in `editor-context-actions.ts`. Reference: document-editor toolbars and context menus in Word and Google Docs.
- Shape: one row; formatting commands that fit stay visible, with overflow in More formatting. An always-visible Actions button exposes commands for the current text, layout, button, media, code block, or table. Never stack selection-specific toolbar rows.
- Placement: the toolbar remains inside the editor and below pinned semantic headers, including nested scroll surfaces. The Actions menu anchors to its button; right-click anchors the same shared Menu at the invocation point with viewport clamping. Popups use the shared top layer.
- Dismissal: Escape restores the invoking content or button focus, outside click dismisses, and actual scrolling closes a pointer menu. A queued scroll that preceded invocation must not close it.
- Keyboard/touch: Shift+F10 or the Context Menu key opens the same actions at the selection. Preserve existing selected text when invoked within it; otherwise target the clicked content. Shift+right-click and disabled/source mode keep the browser menu. Touch keeps native long-press selection and uses the visible Actions button.
- Editing destinations/media opens the shared Dialog, so its fields remain visible on long pages. Keep command implementations shared across all entry points, and preserve editor selection through menu focus changes.

## Dialog (`dialogs`)

- Use: `confirmAction({ title, body, consequences, confirmLabel, tone })` for a yes/no decision; `assets/ts/ui/Dialog.tsx` for modal content; `BottomSheet` for a phone sheet.
- Shape: native modal `<dialog>`; title, short description, optional consequence list; footer with ghost Cancel then the primary (or danger) action named by its outcome. Destructive dialogs use `role="alertdialog"`; irreversible ones can require a typed phrase.
- Placement: centered over an inert page; `BottomSheet` slides up from the bottom edge.
- Dismissal: Escape, the close button, or Cancel. A backdrop click does not dismiss a `Dialog` or a confirmation (it does dismiss a `BottomSheet`, as does a swipe down).
- Keyboard: focus trapped inside; focus returns to the opener on close.

## Tooltip (`tooltip`)

- Use: three forms, one per job.
  - Live-production surfaces (the studio in every workspace and on a phone, every dialog, menu and popover opened over it, and Settings › Studio) never show the browser's own title bubble. Controls still write `title`; `assets/ts/ui/ControlTooltips.tsx`, mounted once at the surface's root as `<ControlTooltips scope={ref} />`, takes every `title` on that root and in any `<dialog>` or popover over it, and shows it as the design system's tooltip. A new live-production screen mounts it the same way; a menu item's hint is its `tooltip`. Gallery: `control-tooltip`.
  - Everywhere else, a native `title` for a short icon-control label. Truncated table cells get the full value as `title` (handled by `DataTable`).
  - The shared `Tooltip` for structured descriptions such as attendance dates: accessible on hover, focus and tap. Keep the trigger named and use `aria-describedby` for the description.
- A hint's words, on a live-production surface: the first line says what the control is and its state ("Off air", "Sync with Program: on"); after a line break (`\n`), what a click does, or what the state means and how to change it. Every icon-only control, every control labeled only by a code (PVW, PGM, PRJ), every state indicator and every menu item whose label does not say its effect has one. A plainly labeled button with nothing to explain has none: never repeat the visible label. A `title` that only repeats the element's own text, as a truncated name does, shows only while that text is cut off.
- Shape and placement: the Tooltip's surface, compact, at most 20rem wide, the first line bold. Above the control from its leading edge, below when there is no room, 8px inside the viewport, near the pointer on a wide control and never under it; beside the menu for a menu item, so it does not cover the items above. In the browser's top layer, so it draws over an open dialog or menu. Native titles are the browser's own.
- Dismissal and keyboard: a control hint shows at once on hover and on keyboard focus (`:focus-visible`), and goes when the pointer leaves, on a press, on Escape and when its control scrolls; a touch never opens one, and nothing shows while dragging. It never takes the pointer. Structured tooltips must remain hoverable and dismiss with Escape and an outside press; ArrowDown from the trigger focuses the help for keyboard scrolling, and Escape returns focus to the trigger.
- Accessibility: an icon-only control keeps its `aria-label`. The layer says a hint once: a first line that repeats the name is not described again, the rest becomes the description, and a control's own `aria-describedby` or `aria-description` stays. Never put essential information only in a tooltip.

## Toast (`toast`)

- Use: `showToast(targetId, message, type)` from `assets/ts/shared/toast.tsx` (the portal wrapper targets `#portal-toast-area`). Never render `Toast` directly in product code.
- Shape: one line with a tone dot, the message, an optional action, and Dismiss; `role="status"`.
- Placement: the fixed toast area of the portal, never inline in content.
- Dismissal: after 5 seconds, or Dismiss. Use it only to confirm a finished action. An error the user must act on goes in an `Alert` or the field status, not only a toast.

## Tabs (`tabs`)

- Use: `assets/ts/components/Tabs.tsx` in the portal (route links with `hrefFor`, or panels); `TabList` for panels inside a view; `ui/Tabs` for a link strip. Inner tab state goes in the URL through `useHashQueryParam`.
- Shape: a horizontal strip of short labels, the active one marked; `attention` adds a danger badge for hidden problems. Never repeat a tab as a "Back" button.
- Placement: directly above the content it switches. At any width, tabs that do not fit go into a More menu at the strip's end, never a sideways scroll; when the current tab is one of them, the menu button shows its label and the current mark.
- Keyboard: Left/Right wrap, Home/End; selection follows focus.

## Panel header (`panel-header`)

- Use: `PanelHeader` from `assets/ts/ui/Panel.tsx`.
- Shape: title left; toolbar right holding the ellipsis `Menu` first (the `menu` prop), then label-width buttons, primary last. The toolbar sets compact density itself, so its buttons take no `size`; `Button` has no small size. On phones the toolbar wraps under the title.
- The menu holds whole-record actions; the buttons hold the one or two frequent ones. Never a separate action or status panel above the content.

## Input group (`input-group`)

- Use: `Toolbar` `search` for list search; a `pk-field__control` row (`TextInput` plus an icon `Button`) for add-to-list fields; the live chat composer for messages.
- Shape: the field and its one action in one row. Search: inline icon button at the field's end, accessible name naming the list ("Search members"). Composer: textarea joined to the primary Send button, status line above the field so nothing moves.
- Keyboard: Enter submits (in a composer Shift+Enter adds a line). The action stays disabled until the shared contract says the value is valid.

## Empty state (`empty-state`)

- Use: `assets/ts/ui/EmptyState.tsx` (`title`, `body`, `action`).
- Shape: a short statement of what is missing and why, left aligned; the title is a paragraph, not a heading.
- Offer `action` only when the surface has no other way to start that command (an `ApiDataTable` create action already counts). Hide panels that would only show an empty state on engagement screens.

## Person hover card (`person-card`)

- Use: the canonical `PersonCard` / `usePersonCard` / `PersonPreview` in `assets/ts/site/PersonCard.tsx`.
- Shape: a portrait, name linked to the public profile when available, identity affiliation, and full role labels. Membership uses the monochrome PKIC mark. Reference: Teams and GitHub profile cards.
- Placement: beside the name through `usePopupPlacement`, in the top layer and within the phone viewport. Moving from the name into the card keeps it open.
- Dismissal: Escape, a tap outside, or leaving both the trigger and card. A tap on the trigger toggles it.
- Keyboard: focusing the trigger opens the card; Tab can reach the profile link. Escape dismisses the card before any surrounding dialog.

## Avatars and badges (`people`)

- Use: `Avatar` (`shape="round"` for people, `"square"` for organizations), `PersonCell` in tables, `Badge` for exceptions.
- Shape: photo, or initials when there is none or it fails to load. Badges have a dot and a tone; expected states are plain text.
- Speaker details: keep personal links beside the name, wrapping as a group on narrow screens, with title and organization text beneath. Organization logos form a separate group on the right on desktop, below the title and links on phones. Never insert a logo into the title or affiliation text. Compact agenda rows show no organization logos; their affiliation text can rotate.

## Workflow stage (`workflow-stage`)

- Use: `Badge` with `tone` and, for in-flight steps, `progress` and `progressStyle`; `DataTable`/`ApiDataTable` `rowTone` and `rowToneStyle` for rows. The stage list (label, tone, progress) lives in the workflow's shared domain module.
- Shape: pill with dot, label in body ink, fill a light mix of the rainbow stop. Rows: label only by default; edge marker (a 0.25rem inset bar on the leading edge, on the record card on phones) for queues; tint (20%, deeper on hover) for short state-led queues. Selection wins over tint.
- Never color by position, never invent a stop outside the rainbow, never let color carry the stage without its label.

## Profile biographies (`profile-biographies`)

- Use `IdentityProfileFields` inside the existing identity profile form. General introduction: **About you**. Organization profile: **Your bio at {organization}**. Speaker onboarding: **Your speaker bio at {organization}**.
- Shared `Field` guidance appears above its control by default; validation feedback stays below. Explain the bio scope there: About you spans roles; an organization bio is reused only when participating as that organization. Neither edit copies into the other.
- The About panel names an organization when using its bio as a fallback. Its menu edits the displayed source and separately offers adding a general introduction.

## Content version notice (`content-version-notice`)

- Use: `site/ContentVersionNotice.tsx` with the selected and latest entries from the shared `ContentVersions` contract. Both maturity models use this component.
- Shape: one slim full-width row below the section navigation, with the draft or historical version at the left and “View current release” at the right. Use plain version text, not a badge; show a linked source revision when available for a draft, including on phones. Hide only the supplementary description on phones.
- Placement: the section navigation and notice share one sticky container beneath the site header. Do not change the hero or repeat the notice in the page body. The current release has no notice.
- Behavior: persistent, without dismissal. The current-release link preserves the equivalent page when available and is an ordinary keyboard-accessible link.

## Page feedback (`content-contribution`)

- Use: `site/ContentContributionLinks.tsx` with canonical source metadata, only on public pages with an editable source. Never portal screens.
- Shape: one centered, muted italic sentence between the content and footer, with an underlined feedback link. No heading, panel, border, or decorative arrow. Wrap naturally on phones.
- A small circular pencil stays at the bottom-right with safe-area spacing and an accessible edit label. On phones it sits in the flow under the invitation, since a floating one covers badges at the cards' right edge. Keep the hero unchanged.
- Blog posts retain their footnote without the invitation; editing and selection feedback remain available.
- Selection feedback includes the page, section or item, wording, source, and available version and revision. General feedback stays independent of the selection. Persistent links work without JavaScript.

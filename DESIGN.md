# ClipFlow design rules

These owner-approved rules apply to the static frontend in `public/`. Preserve caption content styling and existing product flows.

C. DESIGN SYSTEM (every page)
Pages: welcome, index (Studio), captions, publish, creators, profile, settings, account, support, terms, privacy, data-deletion.
Tokens go in theme-system.css. Shared controls go in ui-kit.css. Use only the palette colors below.
C1. Palette roles (exact hex):
- Ink #1A1A1F: page background
- Night #2D2B55: cards, inputs, sidebar, chips
- Cream #F0D9B5: text on dark
- Amber #F4A62A: primary buttons, checked checkboxes, slider fill, focus ring, active sidebar item marker, active chip, theme toggle
- Iris #6A5ACD: processing only (progress ring, loading bars), and the Live tag gradient (Night to Iris)
- Orchid #A678B9: thin low-opacity borders and secondary text
C2. Remove the purple from primary buttons, checkboxes, sliders, sidebar active state, select highlight, input borders, and focus rings. Replace with the C1 roles. Remove all pink. Never use purple on page backgrounds.
C3. Primary button: amber-to-cream gradient (100deg), ink text (#1A1A1F). Keep the existing gradient effects. Keep the animated shimmer on the "Generating Clips" text.
C4. Button labels stay centered horizontally and vertically, and button groups stay centered as they are now. Do not left-align button text or button groups.
C5. Inter is the only UI font, weights 400, 500, 600. Caption-editor fonts stay inside the caption editor.
C6. Type scale: H1 28px, H2 20px, H3 16px, body 14px, small 12px. Headings: letter-spacing -0.02em. Body text: max 65ch. Counters, percentages, and timestamps: font-variant-numeric: tabular-nums.
C7. One component for each control:
- Input: 48px tall, radius 20px, night background, amber focus ring.
- Primary button: 44px tall, radius 20px.
- Secondary button: 44px tall, radius 20px, night background, 1px border.
- Back button: 40px round icon button, same border and states as the secondary button. Never flat.
- Checkbox: 20px, radius 6px, amber fill with ink check when checked.
- Toggle: 44×24, full pill, amber track when on.
- Slider: amber fill, cream thumb.
- Dropdown: one custom component, no native selects. Selected option: amber text.
- Chip or tab: 32px tall, radius 10px. Active: amber fill, ink text.
- Stat cards (Accounts, Queued, Published, Failed): one component.
C8. Radius: page containers 35px, section cards 28px, controls 20px, preview frames 16px, chips 10px, checkboxes 6px, toggles full pill.
C9. Spacing: 4px base grid. Section padding 24px. Gap between sections 16px. Gap between controls 12px.
C10. Clip previews: one 9:16 component, 135×240px, 16px radius, 1px border, "9:16 HD" tag. Same size on Studio results, Publish Center, and Creator Monitor.
C11. Navigation: one workspace sidebar on all workspace pages. One public header on welcome, support, terms, privacy, and data-deletion. Remove duplicate headers and navbars.
C12. Theme: one dark theme from the palette. The Night mode toggle is the same component on every page and only changes token values. No page hard-codes its own colors.
C13. Remove AI-template tells: all-caps eyebrow labels, arrows on buttons ("Generate clips →"), middle-dot metadata ("A · B · C"), gradient washes as background, one border radius on everything, hover animation on every card. Owner exceptions: "Monitor a channel", "Your workspace", "Monitored creators".
C14. Copy: sentence case. Button labels name the action ("Start monitoring", "Save changes", "Publish"). Errors say what happened and what to do. No apologies.

D. EMIL SKILL REVIEW (emilkowalski/skills, emil-design-eng)
Apply to every component you touch:
D1. Buttons: transform: scale(0.97) on :active. Transition exact properties, e.g. transition: transform 160ms cubic-bezier(0.23, 1, 0.32, 1). Never use transition: all.
D2. UI animations under 300ms. Dropdowns 150–250ms. Modals and drawers up to 500ms.
D3. Use ease-out curves. Never ease-in on UI. Entrances start at scale(0.95) with opacity 0, never scale(0).
D4. Hover effects only inside @media (hover: hover) and (pointer: fine).
D5. Popovers and dropdowns scale from their trigger (transform-origin at the trigger). Modals stay centered.
D6. Keyboard-triggered actions get no animation.
D7. Infinite decorative loops only for processing. Under prefers-reduced-motion, remove movement but keep color and opacity transitions.
D8. Animate only transform and opacity where possible.
D9. Avatars: flex-shrink: 0.
Output the review as a markdown table with columns Before | After | Why, one row per fix.


## Owner corrections

- 2026-11-30: Amber replaces purple and pink on actions and interactive states. Iris is reserved for processing and the Live tag.
- 2026-11-30: The top monitor section uses only the heading "Monitor a channel"; remove "Add a creator" and the repeated kicker.
- 2026-11-30: Keep button labels and button groups centered.
- 2026-12-01: Apply the warm dashboard reference across all pages. Use cream and tinted charcoal surfaces, flat amber actions, an 8px spacing rhythm, and one soft card shadow. Day mode is the default for new visitors. Saved preferences and caption content styles still apply.
- 2026-12-01: Caption Editor uses borderless controls, compact dropdowns and segmented buttons, 4px slider tracks, 30px circular controls and swatches, and 7px panel padding.
- 2026-12-01: Match the Studio and Creator Monitor theme switches and center the thumb. Studio sidebar tabs are borderless, and the Creator Monitor sidebar has no frame line. Studio's generation card uses 5px vertical padding and controls that are 10% smaller. Caption Editor panels now use 10px padding.
- 2026-12-01: Keep 10px padding on all four sides of each Caption Editor panel and reduce the content inside each panel by 5%.
- Add a dated entry here whenever the owner corrects a design decision.

## Implementation notes

Shared tokens live in `public/theme-system.css`; controls live in `public/ui-kit.css`. Breakpoints remain literal because CSS variables cannot be used in media conditions. Creative caption colors, fonts and motion belong to exported content and remain editable. The UI processing shimmer is an explicit exception to transform/opacity-only animation.

# Design system

The visual rules of the interface. Follow them on every page.

## Colour
- **Primary: navy.** `--navy-900 #0F1E3D` (primary buttons, selected tab, timecode buttons, logo + company name,
  text), `--navy-800 #16294F`, `--navy-700 #1F3A6E`, `--navy-100 #E6ECF7`, `--navy-50 #F2F5FB`.
- **Secondary: light peach.** `--peach-300 #FFC6A6` (active timeline point, notification dot),
  `--peach-100 #FFEADD` (selected tag, urgent pill), `--peach-50 #FFF6F0` (reply background).
- **Text on any peach surface is grey `--t2`, weight 500.** Never navy or orange on peach.
- Neutrals: page `--bg #F4F6FA`, cards `#FFFFFF`, lines `#E7EAF0`, text `--t1 #0F1E3D`, `--t2 #4A5672`, `--t3 #8A93A8`.
- Top area (header + player + title): flat `#E9EEF8`, rounded bottom 28px, no gradient, no glow.
- Colour hierarchy: everything neutral by default. Colour only for the primary action, the selected state,
  status (done = green `#E3F4EC` / `#1E7A52`), and the active point on the timeline.
- Tags: grey by default (white chip, `--t2`, weight 400); the selected tag peach-100 with `--t2`, weight 500.
- No orange/indigo/purple anywhere.

## Type
- IBM Plex Sans Arabic (self-hosted) for everything; IBM Plex Mono for durations/timecodes.
- Hierarchy by weight and size together: video title 21/30 700 · section title 18 700 · card title / author 15 600 ·
  body 15/25 400 · meta 12–13 400 `--t3` · buttons 15 600 · tabs 15 500 (selected 700).

## Spacing (one scale)
4 · 8 · 12 · 16 · 24 · 32 px. Name↔time 4 · adjacent buttons 8 · inside a note between parts 12 · between cards 12 ·
card padding and screen gutter 16 · before a new section 32.

## Shape
Cards 20px · buttons 14px · pills/chips full · avatars full. Soft shadow on cards:
`0 1px 2px rgba(15,30,61,.04), 0 8px 24px -16px rgba(15,30,61,.25)`. No borders on cards.

## Icons
Phosphor **fill** icons everywhere, no frame or background around them. The only stroke icons are the
previous/next chevrons on the player (`caret-*-bold`). Logo: filled film-slate icon, navy, no box, next to the
company name in navy.

## Header
Sticky, always visible, translucent `rgba(233,238,248,.82)` with backdrop blur. Logo + name on the start side;
bell and avatar on the end side. Notification indicator: an 8px peach-300 dot, no number.

## Player (LTR chrome in every language)
- Video in a 18px-rounded frame inside the top area.
- Centre: play button (white icon on a translucent blurred circle).
- Far left / far right edges: previous / next video as thick-stroke chevrons, no background. In RTL, next = left.
- Timeline: watched part white, rest translucent white; note markers small dots in the same translucent grey;
  the active note point peach-300, larger, with a soft ring.
- Bottom bar: [−5] `0:08 / 0:31` [+5] [volume] … [speed `1.5×` as plain text, no pill] [full screen].
  Current time weight 600, total 400.
- Behaviour: double-tap left/right half = −5/+5 s on touch; ←/→ keys = −5/+5 s; speed cycles 1 → 1.25 → 1.5 → 2 → 0.75.

## Watch page blocks (order)
Sticky header · top area (player, folder crumb with folder icon "حملة … · الفيديو 1 من 5", title, duration pill,
urgent pill, «افتح في Drive» tertiary text link) · progress card (ring "2/6", «أُنجز تعديلان من 6», last note time,
author avatars) · compose card (textarea, current time as plain grey text with clock icon, «سجّل بصوتك» secondary
navy-50, «أرسل» primary navy) · «الملاحظات» + open count · full-width tabs الكل/مفتوحة/منجزة with count badges,
navy underline on the selected one, `role=tablist` · tag chips · note cards.

## Note card
Avatar (initial on a tinted circle) · author 15/600 + relative time 12 `--t3` · timecode button (navy pill, white mono
text, play icon) at the far end · text · replies on peach-50 with small avatar · footer: tag pill, «ردّ» tertiary,
«علّمها منجزة» pill (navy-50, muted check icon; done = green pill «منجزة», text struck through and muted) ·
«…» menu for edit/delete.

## Buttons
Primary: navy-900 fill, white text. Secondary: navy-50 fill, navy-800 text, no border. Tertiary: text only, no border.
Minimum touch target 44px.

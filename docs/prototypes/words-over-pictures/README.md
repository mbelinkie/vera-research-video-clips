# Words over pictures: working test extension

Reference only. Don't merge this branch or ship this code. It was the December 24, 2026 test that decided how VERA saves web pages.

One click scrolls the page, takes pictures with `captureVisibleTab`, joins them, records every visible word and its position with DOM ranges, puts
the page back, and saves one local file that shows selectable words over the picture. It needs only today's permissions: `activeTab`,
`contextMenus`, `scripting`, `storage`.

Known faults to fix in the real version:
- Under memory pressure Chrome can return an old picture. `seams[].differ` in the report notices, but nothing is taken again.
- Pictures still fading in leave a visible join.
- Pages that scroll inside an inner panel aren't handled.
- Strip heights must be whole pixels at every browser zoom (fixed here in 0.0.2; it looped forever at 125% before).

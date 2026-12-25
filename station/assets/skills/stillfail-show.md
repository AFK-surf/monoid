---
name: stillfail-show
description: Show evidence of visible work such as a UI, animation or generated image. Use when people need to judge appearance or interaction.
---

# Show visible work

When building or fixing UI, read its code and the components it already has first: pictures show the result to people,
they do not replace reading the code.

Show the result, not just a description or a request that the user check it themselves. Say what changed, where the evidence came from and what to look at.

| To judge | Show |
|---|---|
| Layout, spacing, colours, a state | Images, compared at a glance |
| Animation, transitions, a sequence | Short video; a frame strip for detailed study |
| Web app / service to click, type in or resize | Web service via `stillfail-jobs` |
| Data, charts, comparisons or interactive choices | Native `.mbui` widget via `stillfail-viz` |

Images plus a service or `.mbui` widget often work together: quick visual review and an interactive version to try.

## Images

- In still.fail, attach with `chat_post(files=[…])` and place with `![](after.png)`. Images on one line appear
  side by side at the same height: `![](before.png) ![](after.png)`.
- Images display at most 360×300, opening full size on click. Include the full window/screen so layout context is clear.
  Use device scale 2 for sharpness.
- Use distinct filenames per post. PNG for UI/text; JPEG for photos or size constraints. Limit: 10 files, 50 MB each.
- Slack uploads below the text; omit Markdown image syntax and describe what the evidence shows.
- In a Markdown file people open from the chat (a report, a doc), name each image by its path from the file's own
  folder (`![](img/shot.png)` beside `report.md`) and keep the images there: the app's preview reads them from that
  folder (png, jpg, gif, webp, svg; up to 8 MB each). Web addresses are not loaded there.

## Video

- Place like an image: `![](demo.webm)` shows a still with a play button. Use mp4 (H.264) or webm (VP8/VP9).
  Keep it short and say what to watch; watch the video end to end before posting.
- Browser recordings (Playwright/CDP) can drop frames on slow machines. Record and screenshot in separate runs
  to avoid blank frames. For exact motion, pause `document.getAnimations()`, step `currentTime` by 1000/60 ms,
  capture each step and assemble a video or contact sheet. Real-time-dependent motion can instead be slowed with
  CDP `Animation.setPlaybackRate` and recorded live.

## Interactive widgets & Web services

- Use `stillfail-viz` (`.mbui` declarative widgets) for inline charts, metrics, comparisons and interactive option
  widgets (`follow_up` puts a choice in the user's composer).
- Use `stillfail-jobs` to start, verify, share and keep a web service available when reviewing a web project.

## A person on the station's screen

When a person needs to act on this machine's display or a browser tab of the station (for example, to log in, approve
a prompt, handle a captcha, or judge something live), the `screen` tool gives the link that opens it in their still.fail
app, where they see and drive it. Post the link with `chat_post kind=need_human` saying what to do there, and end the
turn; `screen` later says whether someone is viewing or controlling it. Not for evidence: show that as above.
The `computer` tool lets you see and operate a screen yourself (screenshots, clicks, keys); for web pages prefer the
browser's DevTools (stillfail-browser), and when a person needs to interact with it, share the screen's link.

## Evidence

- Capture the actual build/page with realistic data, intended sizes and light/dark themes. Label mock-ups as proposals.
- Compare before/after at the same size, data and scroll position. Design alternatives should differ in structure,
  not just a few pixels.
- Inspect images and motion frames yourself: check the change is visible, the build/cache is current, the server
  belongs to you, and nothing else broke. Measured values alone do not demonstrate motion.
- Name the environment and branch/commit. State anything not shown, why, and how it can be checked later.
- Send fresh evidence after each revision.

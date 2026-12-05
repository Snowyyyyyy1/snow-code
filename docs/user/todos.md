# Today

**Today** is a page per day for notes and to-dos. Each environment keeps its pages on its server, so every device connected to it sees the same pages. Open **Today** from the sidebar or the command palette on desktop and web, or the **Today** tab on mobile.

Use the arrows to go to the day before or after, or pick a date; the calendar underlines the days you wrote on. **Back to today** returns to today's page. On mobile, the days stack in one scroll: today on top, then each earlier day that has lines. Pick a date with the calendar button to start the scroll at that day.

A line is a note until you make it a to-do. On today's page, **Left over from earlier days** lists the to-dos you did not finish on earlier days. They stay on their own day until you click **Move to today**.

## Write from the keyboard

| Key                           | Action                                  |
| ----------------------------- | --------------------------------------- |
| Enter                         | New line below                          |
| Tab / Shift+Tab               | Indent / outdent                        |
| Cmd+Enter (Ctrl+Enter)        | Note → to-do → done → note              |
| Backspace at the line start   | Join the line to the one above          |
| Cmd+Shift+↑↓ (Ctrl+Shift+↑↓)  | Move up or down                         |
| Cmd+↑↓ (Ctrl+↑↓)              | Collapse or expand the lines under it   |
| Cmd+Shift+Backspace           | Delete the line and everything under it |
| Delete at the line end        | Join the next line to this one          |
| Option+→ / Option+← at an end | Zoom in to the line / back out          |
| Esc                           | Select the line (see below)             |
| Cmd+Z / Cmd+Shift+Z           | Undo / redo                             |

Checking off a parent does not check off the to-dos under it; the parent shows how many are done. Undo reaches back over every change you made on the page, including deletes from the last hour.

Pasting several lines makes one line each. Indentation nests them, list bullets are dropped, and `[ ]` or `[x]` makes a to-do. **Copy as Markdown** in the **…** menu copies the day the same way.

**Zoom in** (the bullet of a note, or the button on a hovered line) shows a line as its own page, with the path back above it. Press Esc to select a line, then Shift+↑↓ to select more. A selection takes the same keys as a line (Tab, Cmd+Enter, Cmd+Shift+↑↓, Backspace) and Cmd+C copies it as Markdown.

On mobile, tap a line to edit it. The bar above the keyboard does what the keys above do: indent, outdent, note → to-do → done, move up or down, undo, and redo. Its **…** button, or a long-press on a line, moves the line to another day, sets a reminder, turns it into a thread, zooms in, or starts **Select lines**; selected lines share one bar of commands. Tap the box to check a to-do off, tap a fold arrow to collapse, and swipe left to delete. Tap a day's heading to open that day on its own.

## Move a line to another day and set reminders

Hover a line and click the calendar button to move it to today, tomorrow, next week, or any date. The lines under it move with it. The same button sets a reminder (in an hour, this evening, tomorrow morning, or any time).

- **Desktop and web** show the reminder as a notification when the window is in the background, or as a toast when it is in front. Clicking it opens that line's day. The browser asks for notification permission the first time you set a reminder; without it, background reminders stay silent.
- **Mobile** rings at the reminder time even when the app is closed, and a tap opens the Today tab. A reminder set on another device reaches the phone once the app has opened and synced.

A reminder rings once. Changing its time sets it again; a finished to-do does not ring.

## Turn a to-do into a thread

Click the speech-bubble button on a to-do (long-press on mobile) and choose a project. Snow Code opens a new-thread draft with the to-do and its subtasks as a checklist; you can include the to-dos above it, edit the prompt, and pick the model before sending.

The to-do then shows its thread's state—working, needs you, snoozed, unread, or done—and opens the thread when clicked. When the thread is settled, the to-do checks itself off; un-settling the thread reopens it. A to-do you checked off yourself stays checked.

Right-click the thread's state to settle, un-settle, snooze, wake, or mark it unread without leaving Today. On mobile, long-press it to settle, un-settle, wake, or mark it unread.

## Mention threads in a line

Type @ at the start of a line or after a space, then part of a thread's title, and pick the thread from the list. The thread's chip appears after the line's text; click the chip to open the thread. A line can mention several threads. The × on a chip removes that mention and leaves the text as it is.

A mention does not check the to-do off. Only the thread from **Turn into a thread** does that. A deleted thread's mention disappears from its lines.

## Put a thread on Today

Choose **Add to Today** from a thread's menu in the sidebar, the command palette, or the mobile thread list. Today gets a line with the thread's title and state. If the thread already has an open line on another day, that line moves to today instead of being copied. On desktop and web, the same menu then offers **Remove from Today**; the toast that follows can undo it.

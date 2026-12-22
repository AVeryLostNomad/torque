# Changelog

What changed in each version of Torque, newest first. Torque shows these notes
in the app: before an update installs, after it, and under Settings › General.

Add entries under **Unreleased** as you go, in words a user would recognize.
Run `bun run changelog patch` (or `minor` or `major`) to draft the next version
in your Git editor (for example, `EDITOR="code --wait"`). Your entries come
first; review Torque’s suggestions or use the commented commit list if no model
answers. Lines starting with `;` are ignored. Save and close to seal the
version, or clear the draft or quit without saving to cancel.
Review the changes, then commit and push to `main` to publish the update.

## Unreleased

## 1.1.0 — 2026-12-21

### New

- **Conversation history.** Type `/clear` to start fresh in the same chat
  and worktree. Open **History** or type `/history` to read or restore the
  saved messages. `/clear draft` clears only unsent text and attachments.
- **Image viewer.** Click a chat image to zoom, pan or fit it to the window.
- **Approve Always.** Allow all file reads or all image previews in a project
  across chats and models. Commands still match their exact arguments.
  Forget saved approvals in Settings › General.
- **Background work.** Quit or restart the UI without interrupting agents
  or commands. Reopen Torque to see live progress, terminal output and
  unanswered questions. To end the work too, choose **Stop worker and quit**
  under Settings › General.
- **Project handoffs.** Type `@`, pick another sidebar project and send your
  feedback to start a new chat in its own worktree. Follow the link in the
  new chat to return, or choose **Use as context only** before sending to
  stay in the current chat.
- **Live checklist.** Follow completed, active and blocked tasks in one
  expandable list as the agent works.
- **Guide Codex and Claude Code.** Type a correction and press Enter while
  the agent is working. It stays in the same chat, even on another device.

### Improved

- Live preview shows the local page address, **Copy URL** and **Open in
  system browser**, including when you reopen a running preview. Moving
  pages no longer flash blank between frames.
- Torque restores your projects and conversations without waiting for
  background refreshes.
- Long conversations are compacted to fit the model’s context before each
  request. The full transcript stays available in chat.
- Codex’s **View image** shows a clickable preview in the conversation.
  Local screenshots in the system temp folder no longer need a second approval.
- Corrected a few pain points when guiding Codex and Claude Code mid-task.

## 1.0.0 — 2026-12-20

### New

- **What’s new.** Torque tells you what changed: on the update banner before a
  new version installs, in a card the first time you open it, and any time from
  Settings › General.
- **New Project.** Start in a local folder without Git or a GitHub account.
  Add Git history later, or review what to sync to a private GitHub repository.
- **Run menu.** Run package scripts, Makefile targets and suggested commands
  from the top toolbar. The terminal opens with the output.
- **File editor.** Open a file above the conversation, edit with syntax
  highlighting, ask AI about it, and save without leaving Torque.
  Type `.` after an object to browse its members locally, even with AI
  suggestions off. Filter by typing and press Tab or Enter to insert.
- **Incoming commits.** Source Control checks for new pushes when you open
  it and every minute in the active checkout. Review incoming commits, then
  choose **Update worktree** to bring them in without pushing anything.
- **File links.** Click a project path in the terminal or chat to open it.
  Hover over image paths for a preview.
- **Context picker.** Search files, folders, repositories, machines and boards
  with `@`. Collapse groups and review or remove what you picked.
- **Terminal help.** `clear` empties the terminal, commands are suggested as you
  type, and **Draft a command** writes one from a description.
- **Codex modes.** Choose Codex’s Ultra and Persistent modes from the effort
  menu, and turn on Fast mode for the models that offer it.
- **Usage.** The message box shows Claude and Codex limits, reset times and
  your OpenRouter balance. Enter your auto-refill threshold in Settings ›
  Providers › OpenRouter to see how much remains until the next refill.
- **Project menu.** Every project has a menu of its own, with an icon and a
  color that only you see.
- **Notifications.** Optional chimes and system notifications when a turn
  finishes, fails or needs you.
- Conversations name themselves from what you ask.

### Improved

- Messages move into the conversation as soon as you send them.
- Start a project with the small **+** beside the sidebar’s sort button.
- When a command succeeds without printing anything, the terminal shows its
  exit status and working folder.
- The model menu opens and scrolls more smoothly.
- New logo colors, and Torque’s icon in the Dock.
- Get Torque’s desktop apps from account sign-in, device setup or pairing.
- Download verified releases with short-lived links.
- Use desktop downloads built for GitHub releases.

### Fixed

- Scrolling long command output no longer moves the conversation underneath.
- The file editor caret moves with the page as you scroll, without losing
  its smooth motion when you type.

## 0.1.0 — 2026-12-19

### New

- Run Claude Code, Codex and Torque’s own agent from one window. Each
  conversation works in its own Git worktree, so they never step on each other.
- A terminal, files, source control, a live preview and environment variables
  beside every conversation.
- Add a repository from GitHub without cloning it first, or open any Git folder.
- Connect your computers and send work to any of them, and share a project
  with other people.
- Auto approvals: routine commands run on their own and Torque stops only for
  serious red flags.
- Downloads for macOS and Windows. Updates download in the background and
  install when you restart.

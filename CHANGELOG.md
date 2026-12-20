# Changelog

What changed in each version of Torque, newest first. Torque shows these notes
in the app: before an update installs, after it, and under Settings › General.

Add entries under **Unreleased** as you make changes, in words a user would
recognize. `bun run changelog release <version>` turns them into a version.

## Unreleased

### New

- **What’s new.** Torque tells you what changed: on the update banner before a
  new version installs, in a card the first time you open it, and any time from
  Settings › General.
- **Run menu.** The terminal’s Run button lists what the open project can run,
  such as its package scripts and Makefile targets, with a few suggestions of
  its own.
- **Terminal help.** `clear` empties the terminal, commands are suggested as you
  type, and **Draft a command** writes one from a description.
- **Codex modes.** Choose Codex’s Ultra and Persistent modes from the effort
  menu, and turn on Fast mode for the models that offer it.
- **Subscription usage.** The message box shows how much of your Claude and
  Codex plan limits you have used and when they reset.
- **Project menu.** Every project has a menu of its own, with an icon and a
  color that only you see.
- **Notifications.** Optional chimes and system notifications when a turn
  finishes, fails or needs you.
- Conversations name themselves from what you ask.

### Improved

- The model menu opens and scrolls more smoothly.
- New logo colors, and Torque’s icon in the Dock.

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

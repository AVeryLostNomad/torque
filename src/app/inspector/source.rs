use super::*;
use gpui::component::diff::{Diff, DiffHoverHighlight, DiffHunkSeparator, DiffMode};

/// Changes drawn per section before the list is cut short.
const LIMIT: usize = 600;

impl Torque {
    fn toggle_fold(&mut self, key: &'static str, cx: &mut Context<Self>) {
        if !self.git.collapsed.remove(key) {
            self.git.collapsed.insert(key);
        }
        cx.notify();
    }
    pub(super) fn git_panel(&self, w: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if self.workspace.root.is_empty() {
            return panel_scroll("git-panel")
                .child(self.checkout_prompt(cx))
                .into_any_element();
        }
        if self.plain_folder() {
            let busy = self.busy("initGit");
            return panel_scroll("git-panel")
                .child(heading("Local folder"))
                .child(dim("Changes are saved directly in this folder. Enable Git to track revisions on this device."))
                .child(button("init-git", if busy { "Initializing…" } else { "Initialize Git" }, "git-branch")
                    .when(busy, disabled)
                    .when(!busy, |el| el.on_click(cx.listener(|this, _, _, cx| {
                        this.issue(json!({"op":"initGit","id":this.workspace.project}),cx)
                    }))))
                .child(rule())
                .child(dim("Want to work on another device? Review your files before connecting a private GitHub repository."))
                .child(self.sync_button("source-sync", cx))
                .into_any_element();
        }
        let Some(git) = &self.git.data else {
            let enter = appear("git-wait", 200, w, cx);
            return panel_scroll("git-panel")
                .child(dim("Reading Git status…").opacity(enter))
                .into_any_element();
        };
        let shown = reveal(
            "git-diff",
            self.git.viewing && self.git.diff.is_some(),
            280,
            w,
            cx,
        );
        let mut stage = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .relative()
            .overflow_hidden();
        if shown < 0.999 {
            stage = stage.child(layer(-28. * shown, 1. - shown).child(self.git_list(git, w, cx)));
        }
        if shown > 0.001
            && let Some(diff) = &self.git.diff
        {
            stage = stage.child(
                layer(48. * (1. - shown), shown)
                    .occlude()
                    .child(self.diff_view(diff, cx)),
            );
        }
        stage.into_any_element()
    }
    fn git_list(&self, git: &Git, w: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let staged = git
            .changes
            .iter()
            .filter(|c| !matches!(c.index.as_str(), "" | " " | "?" | "!"))
            .collect::<Vec<_>>();
        let unstaged = git
            .changes
            .iter()
            .filter(|c| !matches!(c.work.as_str(), "" | " " | "!"))
            .collect::<Vec<_>>();
        let enter = appear("git-list", 240, w, cx);
        // Sections carry their own bottom spacing so a folding one takes its gap along.
        let mut body = col()
            .w_full()
            .flex_shrink_0()
            .child(self.branch_card(git, w, cx).mb(px(12.)));
        if !self.readonly() {
            let pending = git.changes.iter().filter(|c| !c.protected).count();
            body = body.child(self.commit_box(staged.len(), pending, cx).mb(px(12.)));
        }
        let has_staged = reveal("git-has-staged", !staged.is_empty(), 240, w, cx);
        if has_staged > 0.001 {
            body = body.child(unfold(
                "git-staged",
                has_staged,
                self.change_section(true, &staged, w, cx),
            ));
        }
        let has_changes = reveal("git-has-changes", !unstaged.is_empty(), 240, w, cx);
        if has_changes > 0.001 {
            body = body.child(unfold(
                "git-changes",
                has_changes,
                self.change_section(false, &unstaged, w, cx),
            ));
        }
        let clean = reveal("git-is-clean", git.changes.is_empty(), 240, w, cx);
        if clean > 0.001 {
            body = body.child(unfold(
                "git-clean",
                clean,
                row()
                    .gap(px(7.))
                    .px(px(5.))
                    .pb(px(12.))
                    .child(glyph("check", 13.).text_color(rgb(MINT)))
                    .child(dim("Working tree clean.")),
            ));
        }
        if !git.commits.is_empty() {
            body = body.child(self.history(git, w, cx));
        }
        panel_scroll("git-panel")
            .track_scroll(&self.git.scroll)
            .child(rise(body, enter, 6.))
    }
    fn branch_card(&self, git: &Git, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let readonly = self.readonly();
        let name = if git.branch.is_empty() || git.branch == "HEAD" {
            format!("detached · {}", git.head.get(..7).unwrap_or(&git.head))
        } else {
            git.branch.clone()
        };
        let mut context = col().flex_1().gap(px(3.)).child(
            row()
                .gap(px(7.))
                .child(glyph("git-branch", 13.).text_color(rgb(ACCENT)))
                .child(
                    div()
                        .flex_1()
                        .truncate()
                        .font_family(MONO)
                        .text_size(px(11.))
                        .text_color(rgb(FG))
                        .child(name),
                ),
        );
        if !git.base.is_empty() {
            context = context.child(
                row()
                    .gap(px(8.))
                    .pl(px(20.))
                    .font_family(MONO)
                    .text_size(px(11.))
                    .text_color(rgb(MUTED))
                    .child(div().truncate().child(format!("→ {}", git.base)))
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_color(rgb(if git.ahead > 0 { MINT } else { FAINT }))
                            .child(format!("↑{}", git.ahead)),
                    )
                    .when(git.behind > 0 || git.incoming.is_empty(), |el| {
                        el.child(
                            div()
                                .flex_shrink_0()
                                .text_color(rgb(if git.behind > 0 { AMBER } else { FAINT }))
                                .child(format!("↓{}", git.behind)),
                        )
                    }),
            );
        }
        let mut head = row().gap(px(8.)).child(context);
        if !git.remote.is_empty() && !readonly {
            let pushing = self.busy("push");
            let remote = git.remote.clone();
            head = head.child(
                button("push", if pushing { "Pushing…" } else { "Push" }, "upload")
                    .h(px(28.))
                    .px(px(11.))
                    .text_size(px(12.))
                    .tooltip(move |w, c| Tooltip::new(format!("Push to {remote}")).build(w, c))
                    .when(pushing, disabled)
                    .when(!pushing, |el| {
                        el.on_click(
                            cx.listener(|this, _, _, cx| this.issue(json!({"op":"push"}), cx)),
                        )
                    }),
            );
        }
        // Both regions bring their own top spacing so they fold away completely.
        let mut card = inset().flex_shrink_0().gap(px(0.)).child(head);
        if !git.fetch_error.is_empty() && !git.fetching {
            card = card.child(
                dim(git.fetch_error.clone())
                    .pt(px(8.))
                    .text_color(rgb(AMBER)),
            );
        }
        for (index, incoming) in git.incoming.iter().enumerate() {
            card = card.child(self.incoming(git, index, incoming, cx));
        }
        if self.local_project() {
            card = card.child(row().pt(px(8.)).child(self.sync_button("source-sync", cx)));
        }
        let unbranched = reveal("git-unbranched", !git.own, 240, w, cx);
        if unbranched > 0.001 {
            card = card.child(unfold(
                "git-unbranched-note",
                unbranched,
                dim(if git.head.is_empty() {
                    "This folder has no commits yet. Save a first commit to start using conversation branches."
                } else {
                    "This conversation has no branch yet. One is created the first time an agent edits files."
                })
                    .pt(px(10.))
                    .text_size(px(11.5))
                    .line_height(px(17.)),
            ));
        }
        let landing = reveal(
            "git-landing",
            git.own && !readonly && !git.base.is_empty(),
            240,
            w,
            cx,
        );
        if landing > 0.001 {
            let merging = self.busy("merge");
            let opening = self.busy("pullRequest");
            let idle = !merging && !opening && !self.busy("updateWorktree");
            let pending = git.ahead > 0 || !git.changes.is_empty();
            let merge = primary(
                "merge",
                if merging {
                    "Merging…".to_owned()
                } else {
                    format!("Merge into {}", short(&git.base, 22))
                },
                "git-merge",
            )
            .flex_grow(1.)
            .justify_center()
            .px(px(11.))
            .text_size(px(12.5))
            .when(!idle || !pending, disabled)
            .when(idle && pending, |el| {
                el.on_click(cx.listener(|this, _, _, cx| {
                    let Some(git) = &this.git.data else {
                        return;
                    };
                    let title = format!("Merge into {}?", git.base);
                    let detail = format!(
                        "Pending changes are committed, then this conversation's branch is merged into {} in the project's main checkout. Nothing is pushed.",
                        git.base
                    );
                    this.prompt(title, detail, "Merge", json!({"op":"merge"}), cx)
                }))
            });
            let link = git.pr.clone();
            let request = button(
                "pull-request",
                if opening {
                    "Opening…"
                } else if link.is_empty() {
                    "Create pull request"
                } else {
                    "Open pull request"
                },
                "git-pull-request-arrow",
            )
            .flex_grow(1.)
            .justify_center()
            .px(px(11.))
            .text_size(px(12.5))
            .when(!idle, disabled)
            .when(idle, |el| {
                el.on_click(cx.listener(move |this, _, _, cx| {
                    if link.is_empty() {
                        this.issue(json!({"op":"pullRequest"}), cx)
                    } else if link.starts_with("https://") {
                        cx.open_url(&link)
                    }
                }))
            });
            card = card.child(unfold(
                "git-landing-actions",
                landing,
                row()
                    .pt(px(10.))
                    .gap(px(6.))
                    .flex_wrap()
                    .child(merge)
                    .child(request),
            ));
        }
        card
    }
    fn incoming(
        &self,
        git: &Git,
        index: usize,
        incoming: &Incoming,
        cx: &mut Context<Self>,
    ) -> Div {
        let count = incoming.behind;
        let noun = if count == 1 { "commit" } else { "commits" };
        let mut block = col()
            .mt(px(10.))
            .pt(px(9.))
            .gap(px(4.))
            .border_t_1()
            .border_color(rgba(LINE))
            .child(
                row()
                    .gap(px(6.))
                    .text_size(px(12.))
                    .text_color(rgb(CYAN))
                    .child(glyph("download", 13.))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .child(format!("{count} new {noun} from {}", incoming.source)),
                    ),
            );
        for (i, commit) in incoming.commits.iter().enumerate() {
            let id = commit.id.clone();
            block = block.child(
                control(format!("incoming-{index}-{i}"), commit.subject.clone())
                    .w_full()
                    .h(px(23.))
                    .rounded(px(6.))
                    .gap(px(7.))
                    .px(px(4.))
                    .text_size(px(11.5))
                    .child(
                        div()
                            .font_family(MONO)
                            .text_color(rgb(FAINT))
                            .child(id[..7].to_owned()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(commit.subject.clone()),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"diff","commit":id}), cx)
                    })),
            );
        }
        if self.readonly() {
            return block;
        }
        let problem = if git.branch == "HEAD" {
            Some("Check out a branch before updating.")
        } else if self.dirty_checkout() {
            Some("Save or discard open edits before updating.")
        } else if git
            .changes
            .iter()
            .any(|change| change.index != "?" || !change.protected)
        {
            Some("Commit or stash your changes before updating.")
        } else if self.messages.last().is_some_and(|m| m.state == "running") {
            Some("Wait for this turn to finish before updating.")
        } else {
            None
        };
        let updating = self.busy("updateWorktree");
        let ready = problem.is_none()
            && !updating
            && !git.fetching
            && ![
                "push",
                "merge",
                "pullRequest",
                "commit",
                "stage",
                "discard",
                "send",
            ]
            .iter()
            .any(|op| self.busy(op));
        let label = if updating {
            "Updating…"
        } else if git.own {
            "Update worktree"
        } else {
            "Update branch"
        };
        block = block.child(
            row().gap(px(7.)).pt(px(3.)).child(
                button(format!("update-worktree-{index}"), label, "git-merge")
                    .h(px(27.)).px(px(10.)).text_size(px(12.)).text_color(rgb(CYAN))
                    .when(!ready, disabled)
                    .when(ready, |el| el.on_click(cx.listener(move |this, _, _, cx| {
                        let Some(git) = this.git.data.as_ref() else { return };
                        let Some(update) = git.incoming.get(index) else { return };
                        let title = format!("Update {}?", short(&git.branch, 36));
                        let how = if update.ahead == 0 {
                            format!("Fast-forward to {} ({})", update.source, &update.tip[..7])
                        } else {
                            format!("Merge {} ({}) into this branch, keeping your commits", update.source, &update.tip[..7])
                        };
                        let detail = format!("{how}. Only this checkout changes. Nothing is pushed. If there’s a conflict, Torque cancels the update.");
                        let command = json!({"op":"updateWorktree", "project":this.workspace.project,
                            "thread":this.workspace.thread,"cwd":this.workspace.cwd,"head":git.head,
                            "branch":git.branch,"source":update.source,"remote":update.remote,"tip":update.tip});
                        this.prompt(title, detail, "Update", command, cx);
                    }))),
            ).child(dim(if incoming.ahead == 0 { "Fast-forward" } else { "Merge" }).text_size(px(11.))),
        );
        if let Some(problem) = problem {
            block = block.child(dim(problem).text_size(px(11.)));
        }
        block
    }

    fn commit_box(&self, staged: usize, pending: usize, cx: &mut Context<Self>) -> Div {
        let committing = self.busy("commit");
        let ready = !committing && pending > 0;
        let name = if committing {
            "Committing…"
        } else if staged == 0 {
            "Commit all"
        } else {
            "Commit"
        };
        col()
            .gap(px(7.))
            .flex_shrink_0()
            .child(
                well()
                    .h(px(36.))
                    .child(plain(self.fields.input("commit")))
                    .child(
                        button("commit", name, "check")
                            .h(px(26.))
                            .px(px(11.))
                            .text_size(px(12.))
                            .when(!ready, disabled)
                            .when(ready, |el| {
                                el.on_click(
                                    cx.listener(|this, _, w, cx| this.commit_changes(w, cx)),
                                )
                            }),
                    ),
            )
            .child(
                dim("Agents commit their own work when a turn finishes.")
                    .text_size(px(11.5))
                    .px(px(5.)),
            )
    }
    fn change_section(
        &self,
        staged: bool,
        items: &[&Change],
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let (key, title, group) = if staged {
            ("staged", "Staged Changes", "git-staged-head")
        } else {
            ("changes", "Changes", "git-changes-head")
        };
        let folded = self.git.collapsed.contains(key);
        let group = SharedString::new_static(group);
        let mut actions = hover_actions(group.clone()).child(
            mini(format!("view-{key}"), "View all", "file-diff")
                .on_click(cx.listener(|this, _, _, cx| this.issue(json!({"op":"diff"}), cx))),
        );
        if !self.readonly() {
            actions = actions.child(
                mini(
                    format!("all-{key}"),
                    if staged { "Unstage all" } else { "Stage all" },
                    if staged { "minus" } else { "plus" },
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.issue(json!({"op":"stage","path":"","staged":!staged}), cx)
                })),
            );
        }
        let mut rows = col().w_full().flex_shrink_0();
        for (index, change) in items.iter().take(LIMIT).enumerate() {
            rows = rows.child(self.change_row(change, staged, index, cx));
        }
        if items.len() > LIMIT {
            rows = rows.child(more(items.len() - LIMIT));
        }
        let mut section = col().w_full().flex_shrink_0().pb(px(12.)).child(
            row()
                .group(group)
                .w_full()
                .flex_shrink_0()
                .child(
                    fold_header(key, title, items.len(), folded)
                        .on_click(cx.listener(move |this, _, _, cx| this.toggle_fold(key, cx))),
                )
                .child(actions),
        );
        let open = reveal(
            SharedString::from(format!("git-open-{key}")),
            !folded,
            240,
            w,
            cx,
        );
        if open > 0.001 {
            section = section.child(unfold(
                SharedString::from(format!("git-rows-{key}")),
                open,
                rows,
            ));
        }
        section
    }
    fn change_row(
        &self,
        change: &Change,
        staged: bool,
        index: usize,
        cx: &mut Context<Self>,
    ) -> Div {
        let (dir, name) = split_path(&change.path);
        if change.protected {
            return row()
                .w_full()
                .h(px(28.))
                .flex_shrink_0()
                .px(px(8.))
                .gap(px(7.))
                .text_size(px(12.))
                .text_color(rgb(FAINT))
                .child(glyph("lock", 13.))
                .child(div().flex_1().truncate().child(change.path.clone()))
                .child(div().flex_shrink_0().text_size(px(11.)).child("Protected"));
        }
        let mark = Mark::new(if staged { &change.index } else { &change.work }).unwrap_or(Mark {
            letter: "M",
            color: MODIFIED,
        });
        let untracked = change.index == "?";
        let key = SharedString::from(format!("change-{staged}-{index}"));
        let path = change.path.clone();
        let main = control(key.clone(), change.path.clone())
            .flex_1()
            .h(px(28.))
            .px(px(7.))
            .rounded(px(8.))
            .text_size(px(12.))
            .child(glyph(file_icon(name), 14.).text_color(rgb(mark.color)))
            .child(
                div()
                    .flex_shrink_0()
                    .max_w(relative(0.62))
                    .truncate()
                    .when(mark.letter == "D", |el| el.line_through())
                    .child(name.to_owned()),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(11.))
                    .text_color(rgb(MUTED))
                    .child(dir.to_owned()),
            )
            .child(mark.badge())
            .on_click(cx.listener(move |this, _, w, cx| {
                if untracked {
                    this.open_file_at(path.clone(), None, w, cx)
                } else {
                    this.issue(json!({"op":"diff","path":path}), cx)
                }
            }));
        let line = row()
            .group(key.clone())
            .w_full()
            .flex_shrink_0()
            .child(main);
        if self.readonly() {
            return line;
        }
        let discard = change.path.clone();
        let stage = change.path.clone();
        let edit = change.path.clone();
        line.child(
            hover_actions(key)
                .when(!untracked && mark.letter != "D", |row| {
                    row.child(
                        mini(format!("edit-{staged}-{index}"), "Open in editor", "pencil")
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.open_file_at(edit.clone(), None, w, cx)
                            })),
                    )
                })
                .child(
                    mini(
                        format!("discard-{staged}-{index}"),
                        if untracked {
                            "Delete file"
                        } else {
                            "Discard changes"
                        },
                        if untracked { "trash" } else { "undo-2" },
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let (_, name) = split_path(&discard);
                        let (title, detail, action) = if untracked {
                            (
                                format!("Delete {name}?"),
                                "This untracked file is deleted from disk. This cannot be undone.",
                                "Delete",
                            )
                        } else {
                            (
                                format!("Discard changes to {name}?"),
                                "The file is restored from the last commit, staged or not. This cannot be undone.",
                                "Discard",
                            )
                        };
                        let command = json!({"op":"discard","path":discard});
                        this.prompt(title, detail, action, command, cx)
                    })),
                )
                .child(
                    mini(
                        format!("stage-{staged}-{index}"),
                        if staged { "Unstage" } else { "Stage" },
                        if staged { "minus" } else { "plus" },
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"stage","path":stage,"staged":!staged}), cx)
                    })),
                ),
        )
    }
    fn history(&self, git: &Git, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let folded = self.git.collapsed.contains("commits");
        let mut section = col().w_full().flex_shrink_0().child(
            row().w_full().flex_shrink_0().child(
                fold_header("commits", "Commits", git.commits.len(), folded)
                    .on_click(cx.listener(|this, _, _, cx| this.toggle_fold("commits", cx))),
            ),
        );
        let open = reveal("git-open-commits", !folded, 240, w, cx);
        if open <= 0.001 {
            return section;
        }
        let mut rows = col().w_full().flex_shrink_0();
        for (index, commit) in git.commits.iter().enumerate() {
            let id = commit.id.clone();
            let when = ago(commit.at);
            let byline = if when.is_empty() {
                commit.author.clone()
            } else {
                format!("{} · {when}", commit.author)
            };
            rows = rows.child(
                control(format!("commit-{index}"), commit.subject.clone())
                    .w_full()
                    .h_auto()
                    .min_h(px(26.))
                    .pl(px(4.))
                    .pr(px(7.))
                    .rounded(px(8.))
                    .text_size(px(12.))
                    .child(
                        // The rail bleeds over the row's border so nodes join into one line.
                        div()
                            .relative()
                            .w(px(13.))
                            .h(px(24.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .absolute()
                                    .top(px(-1.))
                                    .bottom(px(-1.))
                                    .left(px(6.))
                                    .w(px(1.))
                                    .bg(rgba(LINE)),
                            )
                            .child(
                                div()
                                    .absolute()
                                    .top(px(8.5))
                                    .left(px(3.))
                                    .size(px(7.))
                                    .rounded_full()
                                    .bg(rgb(if commit.ahead { ACCENT } else { FAINT })),
                            ),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(commit.subject.clone()),
                    )
                    .when(commit.ahead, |el| el.child(kbd("new")))
                    .child(
                        div()
                            .flex_shrink_0()
                            .max_w(px(132.))
                            .truncate()
                            .text_size(px(11.))
                            .text_color(rgb(FAINT))
                            .child(byline),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"diff","commit":id}), cx)
                    })),
            );
        }
        section = section.child(unfold("git-commits", open, rows));
        section
    }
    fn diff_view(&self, diff: &DiffView, cx: &mut Context<Self>) -> Div {
        let state = diff.state.read(cx);
        let mode = state.mode();
        let (files, added, removed) = state.files().iter().fold((0, 0, 0), |sum, file| {
            (
                sum.0 + 1,
                sum.1 + file.additions(),
                sum.2 + file.deletions(),
            )
        });
        let title = if !diff.title.is_empty() {
            diff.title.clone()
        } else if !diff.path.is_empty() {
            diff.path.clone()
        } else {
            "All changes".to_owned()
        };
        let mut heading = col().flex_1().child(
            div()
                .truncate()
                .text_size(px(12.5))
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(FG))
                .child(title),
        );
        if diff.note.is_none() {
            heading = heading.child(
                row()
                    .gap(px(7.))
                    .font_family(MONO)
                    .text_size(px(10.5))
                    .text_color(rgb(FAINT))
                    .child(format!(
                        "{files} {}",
                        if files == 1 { "file" } else { "files" }
                    ))
                    .child(div().text_color(rgb(MINT)).child(format!("+{added}")))
                    .child(div().text_color(rgb(RED)).child(format!("−{removed}"))),
            );
        }
        let mut modes = row().gap(px(2.)).flex_shrink_0();
        for (name, choice) in [("Unified", DiffMode::Unified), ("Split", DiffMode::Split)] {
            modes = modes.child(
                chip(format!("diff-{name}"), name, mode == choice)
                    .h(px(24.))
                    .px(px(9.))
                    .text_size(px(11.5))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(diff) = &this.git.diff {
                            diff.state
                                .update(cx, |state, cx| state.set_mode(choice, cx));
                        }
                        cx.notify()
                    })),
            );
        }
        let body = match &diff.note {
            Some(note) => col().flex_1().p(px(16.)).child(dim(note.clone())),
            None => col().flex_1().w_full().child(
                Diff::new(&diff.state)
                    .line_number(true)
                    .sticky_header(true)
                    .hunk_separator(DiffHunkSeparator::LineInfo)
                    .hover_highlight(DiffHoverHighlight::Line)
                    .soft_wrap(false)
                    // Sticky file headers are painted opaque in this color.
                    .bg(rgb(0x0f1117)),
            ),
        };
        col()
            .size_full()
            .child(
                row()
                    .h(px(46.))
                    .flex_shrink_0()
                    .pl(px(6.))
                    .pr(px(8.))
                    .gap(px(6.))
                    .child(
                        icon_button("close-diff", "Back to changes", "arrow-left")
                            .size(px(28.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.git.viewing = false;
                                cx.notify()
                            })),
                    )
                    .child(heading)
                    .child(modes)
                    .child(
                        icon_button("copy-diff", "Copy patch", "copy")
                            .size(px(28.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some(diff) = &this.git.diff {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        diff.text.clone(),
                                    ));
                                    this.notify("Patch copied", false, cx)
                                }
                            })),
                    ),
            )
            .child(rule())
            .child(body)
    }
}

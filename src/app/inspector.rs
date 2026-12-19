use super::{chat::code, *};

impl Torque {
    pub(super) fn inspector(&self, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let panel = self.panel;
        let mut bar = row()
            .h(px(48.))
            .flex_shrink_0()
            .px(px(14.))
            .gap(px(9.))
            .child(glyph(panel.icon(), 17.).text_color(rgb(ACCENT)))
            .child(heading(panel.title()))
            .child(space());
        let reload = match panel {
            Panel::Files => Some(json!({"op":"files","path":self.files.path})),
            Panel::Source => Some(json!({"op":"git"})),
            Panel::Boards if self.project().is_some_and(|p| p.repo.is_some()) => {
                Some(json!({"op":"boards"}))
            }
            Panel::Environment => Some(json!({"op":"environment","file":self.vault.data.file})),
            Panel::People if self.workspace.connected => Some(json!({"op":"members"})),
            _ => None,
        };
        if let Some(command) = reload {
            bar = bar.child(
                icon_button("reload-inspector", "Refresh", "refresh-cw")
                    .on_click(cx.listener(move |this, _, _, cx| this.issue(command.clone(), cx))),
            );
        }
        bar = bar.child(
            icon_button("close-panel", "Close panel · Esc", "x")
                .on_click(cx.listener(|this, _, w, cx| this.open_panel(Panel::Closed, w, cx))),
        );
        let child = match panel {
            Panel::Agents => self.agent_panel(cx),
            Panel::Files => self.file_panel(width, cx),
            Panel::Source => self.git_panel(cx),
            Panel::Terminal => self.terminal(cx),
            Panel::Settings => self.settings(cx),
            Panel::Projects => self.projects_panel(cx),
            Panel::People => self.people_panel(cx),
            Panel::Preview => self.preview_panel(width, w, cx),
            Panel::Boards => self.board_panel(cx),
            Panel::Environment => self.env_panel(cx),
            Panel::Closed => unreachable!(),
        };
        col()
            .w(px(width))
            .flex_shrink_0()
            .h_full()
            .bg(linear_gradient(
                174.,
                linear_color_stop(rgb(0x23232f), 0.),
                linear_color_stop(rgb(0x1f1f2a), 1.),
            ))
            .border_l_1()
            .border_color(rgba(LINE))
            .child(bar)
            .child(rule())
            .child(child)
    }
    pub(super) fn checkout_prompt(&self, cx: &mut Context<Self>) -> Div {
        let mut group = col().gap(px(9.)).flex_shrink_0();
        let loading = self.busy("checkout");
        group =
            group
                .child(dim(
                    "Browsing on GitHub. Check out the project here to work on its files.",
                ))
                .child(
                    row()
                        .gap(px(6.))
                        .flex_wrap()
                        .child(
                            primary(
                                "checkout",
                                if loading {
                                    "Checking out…"
                                } else {
                                    "Check out"
                                },
                                "download",
                            )
                            .when(!loading, |e| {
                                e.on_click(cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"checkout"}), cx)
                                }))
                            }),
                        )
                        .child(button("link", "Link folder", "folder-open").on_click(
                            cx.listener(|this, _, w, cx| this.choose_path("link", w, cx)),
                        )),
                );
        group
    }
    fn file_panel(&self, width: f32, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("file-panel");
        if let Some(content) = &self.files.open {
            let path = content.path.clone();
            panel = panel.child(
                row()
                    .gap(px(7.))
                    .child(
                        icon_button("close-file", "Back to files", "arrow-left").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.files.open = None;
                                cx.notify()
                            }),
                        ),
                    )
                    .child(label(path.clone()).truncate().flex_1())
                    .child(icon_button("copy-path", "Copy path", "copy").on_click(
                        move |_, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(path.clone()))
                        },
                    )),
            );
            if let Some(photo) = &content.image {
                panel =
                    panel.child(self.image_tile("file-tile".into(), photo, width - 55., 560., cx))
            } else if let Some(text) = &content.text {
                if content.truncated {
                    panel = panel.child(dim("Large file · preview truncated"))
                }
                if text.is_empty() {
                    panel = panel.child(dim("Empty file"))
                } else {
                    panel = panel.child(code("file-body".into(), text));
                }
            } else {
                panel = panel.child(dim("Binary file. Open its folder to view it locally."))
            }
            return panel.into_any_element();
        }
        if self.workspace.cwd.is_empty() {
            panel = panel.child(self.checkout_prompt(cx)).child(rule());
        }
        let path = self.files.path.clone();
        let parent = path
            .rsplit_once('/')
            .map(|(head, _)| head.to_owned())
            .unwrap_or_default();
        panel = panel.child(
            row()
                .gap(px(5.))
                .when(!path.is_empty(), |e| {
                    e.child(
                        icon_button("up-dir", "Parent folder", "arrow-left").on_click(cx.listener(
                            move |this, _, _, cx| {
                                this.issue(json!({"op":"files","path":parent}), cx)
                            },
                        )),
                    )
                })
                .child(
                    dim(if path.is_empty() {
                        "Project root".to_string()
                    } else {
                        path
                    })
                    .truncate()
                    .flex_1(),
                )
                .when(!self.workspace.cwd.is_empty(), |e| {
                    e.child(
                        icon_button("reveal", "Reveal folder", "external-link").on_click(
                            cx.listener(|this, _, _, cx| {
                                cx.reveal_path(
                                    &PathBuf::from(&this.workspace.cwd).join(&this.files.path),
                                )
                            }),
                        ),
                    )
                }),
        );
        if self.busy("files") || self.busy("file") {
            panel = panel.child(dim("Reading files…"))
        } else if self.files.entries.is_empty() {
            panel = panel.child(dim("This folder is empty."))
        }
        let mut list = col().flex_shrink_0().gap(px(1.));
        for (i, item) in self.files.entries.iter().enumerate() {
            let path = item.path.clone();
            let dir = item.kind == "dir";
            let other = item.kind == "other";
            list = list.child(
                option(
                    format!("entry-{i}"),
                    item.name.clone(),
                    if dir {
                        "folder"
                    } else if other {
                        "link"
                    } else {
                        "file-text"
                    },
                    false,
                )
                .when(dir, |e| {
                    e.child(glyph("chevron-right", 12.).text_color(rgb(FAINT)))
                })
                .when(other, |e| e.opacity(0.6).cursor_default())
                .when(!other, |e| {
                    e.on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":if dir{"files"}else{"file"},"path":path}), cx)
                    }))
                }),
            );
        }
        panel.child(list).into_any_element()
    }
    pub(super) fn create_tree(&mut self, cx: &mut Context<Self>) {
        if !self.busy("createTree") {
            self.issue(json!({"op":"createTree","branch":self.fields.get("branch",cx),"base":self.fields.get("base",cx)}),cx)
        }
    }
    pub(super) fn attach_branch(&mut self, cx: &mut Context<Self>) {
        if !self.busy("attachBranch") {
            self.issue(
                json!({"op":"attachBranch", "branch":self.fields.get("attachBranch",cx)}),
                cx,
            );
        }
    }
    fn git_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("git-panel");
        if self.workspace.root.is_empty() {
            return panel.child(self.checkout_prompt(cx)).into_any_element();
        }
        let Some(git) = &self.git.data else {
            return panel.child(dim("Reading Git status…")).into_any_element();
        };
        if let Some((path, diff)) = &self.git.diff {
            panel =
                panel.child(
                    row()
                        .gap(px(8.))
                        .child(
                            icon_button("close-diff", "Back to changes", "arrow-left").on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.git.diff = None;
                                    cx.notify()
                                }),
                            ),
                        )
                        .child(
                            label(if path.is_empty() {
                                "All changes".into()
                            } else {
                                path.clone()
                            })
                            .truncate()
                            .flex_1(),
                        )
                        .child(icon_button("copy-diff", "Copy diff", "copy").on_click(
                            cx.listener(|this, _, _, cx| {
                                if let Some((_, text)) = &this.git.diff {
                                    cx.write_to_clipboard(ClipboardItem::new_string(text.clone()))
                                }
                            }),
                        )),
                );
            if diff.is_empty() {
                panel = panel.child(dim("No tracked diff. Stage a new file to include it."))
            }
            for line in diff.lines().take(2400) {
                let (bg, fg) = if line.starts_with('+') {
                    (0x68dda514, MINT)
                } else if line.starts_with('-') {
                    (0xff839314, RED)
                } else if line.starts_with("@@") {
                    (0xad90ff18, ACCENT)
                } else {
                    (0, TEXT)
                };
                panel = panel.gap_0().child(
                    label(short(line, 2000))
                        .font_family(MONO)
                        .text_size(px(12.))
                        .line_height(px(18.))
                        .px(px(4.))
                        .bg(rgba(bg))
                        .text_color(rgb(fg))
                        .flex_shrink_0(),
                );
            }
            if diff.lines().nth(2400).is_some() {
                panel = panel.child(dim(
                    "Showing the first 2,400 lines. Copy to see the full diff.",
                ))
            }
            return panel.into_any_element();
        }
        panel = panel.child(
            row()
                .gap(px(8.))
                .child(heading("Worktrees"))
                .child(space())
                .child(
                    icon_button("show-working-copy", "Reveal working folder", "folder-open")
                        .on_click(cx.listener(|this, _, _, cx| {
                            cx.reveal_path(PathBuf::from(&this.workspace.cwd).as_path())
                        })),
                )
                .when(!self.readonly(), |el| {
                    el.child(button("add-tree", "New", "plus").on_click(cx.listener(
                        |this, _, w, cx| {
                            this.git.creating = !this.git.creating;
                            if this.git.creating {
                                this.fields.focus("branch", w, cx)
                            }
                            cx.notify()
                        },
                    )))
                }),
        );
        if self.git.creating || git.trees.is_empty() {
            panel = panel.child(
                col()
                    .gap(px(8.))
                    .flex_shrink_0()
                    .child(self.fields.input("branch"))
                    .child(self.fields.input("base"))
                    .child(
                        primary(
                            "create-tree",
                            if self.busy("createTree") {
                                "Creating…"
                            } else {
                                "Create worktree"
                            },
                            "git-branch-plus",
                        )
                        .justify_center()
                        .on_click(cx.listener(|this, _, _, cx| this.create_tree(cx))),
                    ),
            );
        }
        let mut trees = col().gap(px(3.)).flex_shrink_0();
        for (index, tree) in git.trees.iter().enumerate() {
            let path = tree.path.clone();
            let current = path == self.workspace.cwd;
            let display = path.clone();
            let remove = path.clone();
            let title = if tree.branch.is_empty() || tree.branch == "HEAD" {
                format!("Detached · {}", short(&tree.head, 8))
            } else {
                tree.branch.clone()
            };
            trees=trees.child(row().gap(px(6.)).child(option(format!("tree-{index}"),title,"git-branch",current).w_auto().flex_1().tooltip(move|w,c|gpui::component::tooltip::Tooltip::new(display.clone()).build(w,c))
                .when(current,|el|el.child(glyph("check",14.))).when(!current && !self.readonly(),|el|el.on_click(cx.listener(move|this,_,_,cx|this.issue(json!({"op":"switchTree","path":path}),cx)))))
                .when(index>0 && !current && !tree.locked && !self.readonly(),|el|el.child(icon_button(format!("remove-{index}"),"Remove clean worktree","trash-2").on_click(cx.listener(move|this,_,_,cx|{
                    this.prompt("Remove this worktree?",format!("Git will refuse if this checkout contains changes. The branch will remain.\n{remove}"),"Remove",json!({"op":"removeTree","path":remove}),cx)
                })))));
        }
        panel = panel.child(trees).child(rule()).child(
            row()
                .gap(px(6.))
                .child(heading(format!("Changes · {}", git.changes.len())))
                .child(space())
                .when(!git.changes.is_empty(), |e| {
                    e.child(button("diff-all", "Diff", "diff").on_click(
                        cx.listener(|this, _, _, cx| this.issue(json!({"op":"diff"}), cx)),
                    ))
                }),
        );
        if git.changes.is_empty() {
            panel = panel.child(dim(if git.head.is_empty() {
                "No commits yet. Stage files to create the first one."
            } else {
                "Working tree clean."
            }))
        }
        for (staged, title) in [(true, "Staged"), (false, "Working tree")] {
            let items = git
                .changes
                .iter()
                .filter(|c| {
                    if staged {
                        !matches!(c.index.as_str(), " " | "?")
                    } else {
                        c.work != " "
                    }
                })
                .collect::<Vec<_>>();
            if items.is_empty() {
                continue;
            }
            panel = panel.child(dim(title));
            let mut list = col().flex_shrink_0();
            for (index, c) in items.into_iter().enumerate() {
                if c.protected && !staged {
                    list = list.child(
                        row()
                            .gap(px(8.))
                            .px(px(6.))
                            .h(px(30.))
                            .child(glyph("lock-keyhole", 14.).text_color(rgb(AMBER)))
                            .child(div().flex_1().truncate().child(c.path.clone()))
                            .child(dim("Protected")),
                    );
                    continue;
                }
                let path = c.path.clone();
                let file = path.clone();
                let status = if staged { &c.index } else { &c.work };
                let untracked = c.index == "?";
                list = list.child(
                    row()
                        .gap(px(6.))
                        .child(
                            control(format!("change-{staged}-{index}"), path.clone())
                                .flex_1()
                                .px(px(6.))
                                .gap(px(8.))
                                .child(
                                    dim(status.clone())
                                        .text_color(rgb(if status == "D" {
                                            RED
                                        } else if staged {
                                            MINT
                                        } else {
                                            AMBER
                                        }))
                                        .font_family(MONO),
                                )
                                .child(div().flex_1().truncate().child(path.clone()))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if untracked {
                                        this.panel = Panel::Files;
                                    }
                                    this.issue(
                                        json!({"op":if untracked{"file"}else{"diff"},"path":path}),
                                        cx,
                                    );
                                })),
                        )
                        .when(!self.readonly(), |e| {
                            e.child(
                                icon_button(
                                    format!("stage-{staged}-{index}"),
                                    if staged { "Unstage" } else { "Stage" },
                                    if staged { "minus" } else { "plus" },
                                )
                                .on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.issue(
                                            json!({"op":"stage","path":file,"staged":!staged}),
                                            cx,
                                        )
                                    },
                                )),
                            )
                        }),
                );
            }
            panel = panel.child(list);
        }
        if !self.readonly() {
            let detached = git.branch == "HEAD";
            if detached {
                panel = panel
                    .child(dim("Create a branch here to push. Your staged and working changes stay in this worktree."))
                    .child(self.fields.input("attachBranch"))
                    .child(
                        button("attach-branch", if self.busy("attachBranch") { "Creating…" } else { "Create branch here" }, "git-branch-plus")
                            .justify_center()
                            .on_click(cx.listener(|this, _, _, cx| this.attach_branch(cx))),
                    );
            }
            panel = panel.child(self.fields.input("commit")).child(
                row()
                    .gap(px(6.))
                    .child(
                        primary("commit", "Commit staged", "git-commit-horizontal").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.issue(
                                    json!({"op":"commit","message":this.fields.get("commit",cx)}),
                                    cx,
                                )
                            }),
                        ),
                    )
                    .when(!detached, |el| {
                        el.child(button("push", "Push", "arrow-up").on_click(cx.listener(
                            |this, _, _, cx| {
                                this.prompt(
                                    "Push this branch?",
                                    "Publish committed changes to the configured Git remote.",
                                    "Push",
                                    json!({"op":"push"}),
                                    cx,
                                )
                            },
                        )))
                    }),
            );
        }
        panel.into_any_element()
    }
    fn terminal(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("terminal-panel");
        let shell = ["", "bash", "powershell", "cmd"][self.console.shell];
        let mut choices = row().gap(px(3.)).flex_wrap();
        for (i, name) in ["Auto", "Bash", "PowerShell", "CMD"]
            .into_iter()
            .enumerate()
        {
            choices = choices.child(
                control(format!("shell-{i}"), name)
                    .px(px(8.))
                    .when(i == self.console.shell, |e| {
                        e.bg(rgba(SELECT)).text_color(rgb(ACCENT))
                    })
                    .child(name)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.console.shell = i;
                        this.console.compiled = None;
                        cx.notify()
                    })),
            );
        }
        panel=panel.child(choices).child(Textarea::new(&self.fields.script).aria_label("Portable script").font_family(MONO).text_size(px(13.)))
            .child(row().gap(px(7.)).flex_wrap().child(primary("run-action","Run","play").on_click(cx.listener(move|this,_,_,cx|{
                let source=this.fields.script.read(cx).value().to_string();
                if !source.trim().is_empty(){this.issue(json!({"op":"run","source":source,"shell":shell}),cx)}
            }))).child(button("show-script","Translate","code-xml").on_click(cx.listener(move|this,_,_,cx|{
                let shell=if shell.is_empty(){if cfg!(windows){"powershell"}else{"bash"}}else{shell};
                this.issue(json!({"op":"compile","shell":shell,"source":this.fields.script.read(cx).value().to_string()}),cx)
            }))).child(space()).child(icon_button("script-help","Portable action syntax","circle-question-mark").on_click(cx.listener(|this,_,_,cx|this.issue(json!({"op":"guide"}),cx)))));
        if let Some(script) = &self.console.compiled {
            panel = panel
                .child(
                    row()
                        .child(heading("Portable actions"))
                        .child(space())
                        .child(icon_button("close-script", "Hide details", "x").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.console.compiled = None;
                                cx.notify()
                            }),
                        )),
                )
                .child(code("compiled".into(), script));
        }
        let jobs = self
            .console
            .jobs
            .iter()
            .filter(|j| j.project == self.workspace.project && j.thread == self.workspace.thread)
            .collect::<Vec<_>>();
        if let Some(job) = jobs
            .iter()
            .find(|j| j.id == self.console.active)
            .or_else(|| jobs.last())
        {
            let id = job.id.clone();
            let mut tabs = row().gap(px(4.)).flex_wrap();
            for (i, item) in jobs.iter().enumerate() {
                let key = item.id.clone();
                tabs = tabs.child(
                    control(format!("job-{i}"), short(&item.source, 44))
                        .px(px(7.))
                        .gap(px(5.))
                        .when(item.id == id, |e| e.bg(rgba(SELECT)))
                        .child(dot(match item.exit {
                            None => AMBER,
                            Some(0) => MINT,
                            _ => RED,
                        }))
                        .child(short(item.source.lines().next().unwrap_or("Shell"), 16))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.console.active = key.clone();
                            cx.notify()
                        })),
                );
            }
            let output = if job.text.is_empty() {
                if job.exit.is_some() {
                    "No output"
                } else {
                    "Running…"
                }
            } else {
                &job.text
            };
            panel = panel.child(tabs).child(
                inset()
                    .child(
                        row()
                            .child(dim(job
                                .exit
                                .map(|n| format!("Exit {n}"))
                                .unwrap_or_else(|| "Running".into())))
                            .child(space())
                            .when(job.exit.is_none(), |e| {
                                e.child(button("stop-job", "Stop", "square").on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.issue(json!({"op":"stopJob","id":id}), cx)
                                    },
                                )))
                            }),
                    )
                    .child(
                        col()
                            .id("job-log")
                            .max_h(px(260.))
                            .overflow_y_scroll()
                            .track_scroll(&self.console.scroll)
                            .child(code(format!("job-text-{}", job.id), output)),
                    ),
            );
        }
        panel=panel.child(rule()).child(heading("Quick actions")).child(dim("Load an action into the editor to review it before running."))
            .child(row().gap(px(6.)).child(div().flex_1().child(self.fields.input("action"))).child(button("save-action",if self.console.script_id.is_empty(){"Save"}else{"Update"},"save").on_click(cx.listener(|this,_,w,cx|{
                this.issue(json!({"op":"action","id":this.console.script_id,"title":this.fields.get("action",cx),"source":this.fields.script.read(cx).value().to_string()}),cx);
                this.console.script_id.clear();this.fields.set("action","",w,cx);
            }))));
        for (index, a) in self.workspace.actions.iter().enumerate() {
            let key = a.id.clone();
            let remove = key.clone();
            let title = a.title.clone();
            let source = a.source.clone();
            let author = a.author.clone();
            panel = panel.child(
                row()
                    .gap(px(4.))
                    .child(
                        option(
                            format!("quick-{index}"),
                            a.title.clone(),
                            "terminal",
                            a.id == self.console.script_id,
                        )
                        .w_auto()
                        .flex_1()
                        .tooltip(move |w, c| {
                            gpui::component::tooltip::Tooltip::new(format!("Saved by {author}"))
                                .build(w, c)
                        })
                        .on_click(cx.listener(move |this, _, w, cx| {
                            this.console.script_id = key.clone();
                            this.fields.set("action", title.clone(), w, cx);
                            this.fields
                                .script
                                .update(cx, |s, cx| s.set_value(source.clone(), w, cx));
                            cx.notify()
                        })),
                    )
                    .child(
                        icon_button(format!("delete-action-{index}"), "Delete action", "trash-2")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.prompt(
                                    "Delete this action?",
                                    "This removes it for everyone on the project.",
                                    "Delete",
                                    json!({"op":"action","id":remove,"deleted":true}),
                                    cx,
                                )
                            })),
                    ),
            );
        }
        panel.into_any_element()
    }
}
pub(super) fn panel_scroll(id: &'static str) -> Stateful<Div> {
    col()
        .id(id)
        .flex_1()
        .w_full()
        .overflow_y_scroll()
        .p(px(16.))
        .pb(px(30.))
        .gap(px(12.))
}

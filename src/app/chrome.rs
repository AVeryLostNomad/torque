use super::*;

impl Torque {
    pub(super) fn visible_projects(&self, cx: &App) -> Vec<&Project> {
        let query = self.fields.get("search", cx).to_lowercase();
        let mut result = self
            .projects
            .iter()
            .filter(|p| {
                (self.show_hidden || !p.hidden)
                    && (self.group.is_empty() || p.group == self.group)
                    && (query.is_empty()
                        || p.name.to_lowercase().contains(&query)
                        || p.group.to_lowercase().contains(&query))
            })
            .collect::<Vec<_>>();
        result.sort_by(|a, b| b.local.cmp(&a.local).then(a.name.cmp(&b.name)));
        result
    }
    pub(super) fn set_group(&mut self, cx: &mut Context<Self>) {
        let Some(p) = self.projects.iter().find(|p| p.id == self.manage_id) else {
            return;
        };
        self.issue(
            json!({"op":"layout","id":p.id,"group":self.fields.get("group",cx),"hidden":p.hidden}),
            cx,
        );
    }
    fn manage(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.manage_id = id;
        let group = self
            .projects
            .iter()
            .find(|p| p.id == self.manage_id)
            .map(|p| p.group.clone())
            .unwrap_or_default();
        self.fields.set("group", group, window, cx);
        self.open_panel(Panel::Projects, window, cx);
    }
    fn group_menu(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut groups = self
            .projects
            .iter()
            .map(|p| p.group.as_str())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        groups.sort_unstable();
        groups.dedup();
        let mut menu = glass()
            .id("group-menu")
            .occlude()
            .absolute()
            .top(px(132.))
            .left(px(12.))
            .w(px(RAIL - 24.))
            .max_h(px(340.))
            .overflow_y_scroll()
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.popup = Popup::None;
                cx.notify()
            }))
            .child(
                option(
                    "any-group",
                    "All projects",
                    "folders",
                    self.group.is_empty(),
                )
                .on_click(cx.listener(|this, _, _, cx| {
                    this.group.clear();
                    this.popup = Popup::None;
                    cx.notify()
                })),
            );
        for group in groups {
            let name = group.to_owned();
            menu = menu.child(
                option(
                    format!("group-{group}"),
                    name.clone(),
                    "folder",
                    self.group == group,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.group = name.clone();
                    this.popup = Popup::None;
                    cx.notify()
                })),
            );
        }
        menu.child(rule())
            .child(
                option("show-hidden", "Include hidden", "eye", self.show_hidden).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.show_hidden = !this.show_hidden;
                        this.popup = Popup::None;
                        cx.notify()
                    }),
                ),
            )
            .child(
                option("manage-projects", "Manage projects", "settings-2", false).on_click(
                    cx.listener(|this, _, w, cx| {
                        this.manage(this.workspace.project.clone(), w, cx)
                    }),
                ),
            )
    }
    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let projects = self.visible_projects(cx);
        let mut list = col()
            .id("projects")
            .flex_1()
            .gap(px(3.))
            .overflow_y_scroll()
            .px(px(9.))
            .pb(px(18.));
        if projects.is_empty() {
            let empty = self.projects.is_empty();
            list = list.child(
                col()
                    .px(px(10.))
                    .py(px(12.))
                    .gap(px(10.))
                    .child(
                        dim(if empty {
                            "Open a Git folder or connect GitHub to list your repositories here."
                        } else {
                            "No matching projects."
                        })
                        .line_height(px(18.)),
                    )
                    .when(!empty, |el| {
                        el.child(button("clear-search", "Clear filters", "x").on_click(
                            cx.listener(|this, _, w, cx| {
                                this.group.clear();
                                this.show_hidden = true;
                                this.fields.set("search", "", w, cx);
                                cx.notify()
                            }),
                        ))
                    }),
            );
        }
        for p in projects {
            let selected = p.id == self.workspace.project;
            let name = p.name.clone();
            let key = p.id.clone();
            let manage_id = key.clone();
            let project_btn = control(format!("project-{key}"), name.clone())
                .flex_1()
                .min_w_0()
                .px(px(8.))
                .gap(px(8.))
                .h(px(33.))
                .aria_selected(selected)
                .child(
                    glyph(
                        if p.hidden {
                            "eye-off"
                        } else if p.repo.as_ref().is_some_and(|r| r.private) {
                            "lock-keyhole"
                        } else if p.local {
                            "folder"
                        } else {
                            "github"
                        },
                        15.,
                    )
                    .text_color(rgb(if selected { ACCENT } else { MUTED })),
                )
                .child(
                    div()
                        .flex_1()
                        .truncate()
                        .font_weight(if selected {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::NORMAL
                        })
                        .child(name.clone()),
                )
                .tooltip(move |w, c| {
                    gpui::component::tooltip::Tooltip::new(name.clone()).build(w, c)
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.issue(json!({"op":"project","id":key}), cx)
                }));
            list = list.child(
                row()
                    .group("project-row")
                    .rounded(px(9.))
                    .when(selected, |el| el.bg(rgba(SELECT)))
                    .child(project_btn)
                    .child(
                        icon_button(format!("manage-{manage_id}"), "Project options", "ellipsis")
                            .w(px(26.))
                            .when(!selected, |e| {
                                e.opacity(0.).group_hover("project-row", |s| s.opacity(1.))
                            })
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.manage(manage_id.clone(), w, cx)
                            })),
                    ),
            );
            if selected {
                let mut threads = col().pl(px(13.)).py(px(2.)).gap(px(2.)).flex_shrink_0();
                if !self.readonly() {
                    threads = threads.child(
                        option(
                            "new-chat",
                            "New conversation",
                            "square-pen",
                            self.workspace.thread.is_empty(),
                        )
                        .text_color(rgb(ACCENT))
                        .on_click(
                            cx.listener(|this, _, _, cx| this.issue(json!({"op":"new"}), cx)),
                        ),
                    );
                }
                for thread in &self.workspace.threads {
                    let tid = thread.id.clone();
                    let title = thread.title.clone();
                    let icon = if thread.card.is_some() {
                        "panel-top"
                    } else if thread.origin.is_some() {
                        "git-fork"
                    } else {
                        "message-square"
                    };
                    threads = threads.child(
                        option(
                            format!("thread-{tid}"),
                            title.clone(),
                            icon,
                            tid == self.workspace.thread,
                        )
                        .when(tid != self.workspace.thread, |el| el.text_color(rgb(MUTED)))
                        .when(thread.running(), |el| el.child(dot(MINT)))
                        .tooltip(move |w, c| {
                            gpui::component::tooltip::Tooltip::new(title.clone()).build(w, c)
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"thread","id":tid}), cx)
                        })),
                    );
                }
                list = list.child(threads);
            }
        }
        let account = self
            .workspace
            .identity
            .as_ref()
            .map(|i| i.login.clone())
            .unwrap_or_else(|| "Local workspace".into());
        let device = &self.workspace.hardware;
        let cloud = if self.workspace.connected {
            "Synced"
        } else if self.workspace.hub.is_empty() {
            "This device"
        } else {
            "Hub offline"
        };
        let search = row()
            .mx(px(13.))
            .px(px(9.))
            .h(px(33.))
            .rounded(px(9.))
            .bg(rgba(0x08091155))
            .border_1()
            .border_color(rgba(LINE))
            .gap(px(6.))
            .child(glyph("search", 15.).text_color(rgb(MUTED)))
            .child(
                div().flex_1().child(
                    self.fields
                        .input("search")
                        .appearance(false)
                        .bordered(false)
                        .text_size(px(13.)),
                ),
            )
            .when(self.fields.get("search", cx).is_empty(), |e| {
                e.child(
                    dim(if cfg!(target_os = "macos") {
                        "⌘K"
                    } else {
                        "Ctrl K"
                    })
                    .text_size(px(11.)),
                )
            });
        col()
            .w(px(RAIL))
            .flex_shrink_0()
            .h_full()
            .relative()
            .bg(rgba(GLASS))
            .border_r_1()
            .border_color(rgba(LINE))
            .child(
                row()
                    .h(px(TOP))
                    .px(px(14.))
                    .flex_shrink_0()
                    .gap(px(7.))
                    .when(cfg!(target_os = "macos"), |e| e.pl(px(93.)))
                    .child(mark(20.))
                    .child(heading("Torque").text_size(px(15.)))
                    .child(space())
                    .child(
                        icon_button("hide-rail", "Hide projects", "panel-left").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.rail = false;
                                cx.notify()
                            }),
                        ),
                    ),
            )
            .child(search)
            .child(
                row()
                    .px(px(13.))
                    .mt(px(15.))
                    .mb(px(6.))
                    .gap(px(3.))
                    .child(
                        control("groups", "Filter projects")
                            .px(px(6.))
                            .gap(px(3.))
                            .min_w_0()
                            .max_w(px(155.))
                            .child(div().truncate().font_weight(FontWeight::MEDIUM).child(
                                if self.group.is_empty() {
                                    "Projects".to_string()
                                } else {
                                    self.group.clone()
                                },
                            ))
                            .child(glyph("chevron-down", 13.).text_color(rgb(FAINT)))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.popup = if this.popup == Popup::Groups {
                                    Popup::None
                                } else {
                                    Popup::Groups
                                };
                                cx.notify()
                            })),
                    )
                    .child(space())
                    .when(self.workspace.identity.is_some(), |el| {
                        el.child(
                            icon_button(
                                "refresh-projects",
                                "Refresh GitHub projects",
                                "refresh-cw",
                            )
                            .on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"refresh"}), cx)
                                }),
                            ),
                        )
                    })
                    .child(
                        icon_button("add-project", "Open Git project", "plus")
                            .on_click(cx.listener(|this, _, w, cx| this.choose_path("add", w, cx))),
                    ),
            )
            .child(list)
            .child(
                col().p(px(10.)).gap(px(8.)).child(rule()).child(
                    row()
                        .gap(px(4.))
                        .child(
                            control("account", "Account and devices")
                                .flex_1()
                                .min_w_0()
                                .h(px(46.))
                                .px(px(6.))
                                .gap(px(10.))
                                .child(
                                    row()
                                        .size(px(31.))
                                        .rounded_full()
                                        .bg(rgba(SELECT))
                                        .justify_center()
                                        .child(
                                            glyph(
                                                if self.workspace.identity.is_some() {
                                                    "github"
                                                } else {
                                                    "monitor"
                                                },
                                                16.,
                                            )
                                            .text_color(rgb(ACCENT)),
                                        ),
                                )
                                .child(
                                    col()
                                        .flex_1()
                                        .gap(px(2.))
                                        .child(
                                            label(account)
                                                .truncate()
                                                .font_weight(FontWeight::MEDIUM),
                                        )
                                        .child(
                                            row()
                                                .gap(px(6.))
                                                .child(dot(
                                                    if self.workspace.connected
                                                        || self.workspace.hub.is_empty()
                                                    {
                                                        MINT
                                                    } else {
                                                        AMBER
                                                    },
                                                ))
                                                .child(
                                                    dim(format!("{} · {cloud}", device.name))
                                                        .truncate()
                                                        .text_size(px(11.)),
                                                ),
                                        ),
                                )
                                .on_click(cx.listener(|this, _, w, cx| {
                                    this.account.tab = 1;
                                    this.open_panel(Panel::Settings, w, cx)
                                })),
                        )
                        .child(icon_button("settings", "Settings", "settings").on_click(
                            cx.listener(|this, _, w, cx| {
                                this.account.tab = 0;
                                this.toggle_panel(Panel::Settings, w, cx)
                            }),
                        )),
                ),
            )
            .when(self.popup == Popup::Groups, |el| {
                el.child(self.group_menu(cx))
            })
    }
    fn topbar(&self, rail: bool, compact: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let mut left = row().min_w_0().gap(px(9.)).flex_1();
        if !rail {
            if cfg!(target_os = "macos") {
                left = left.pl(px(77.));
            }
            left = left.child(
                icon_button("show-rail", "Show projects", "panel-left").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.rail = true;
                        cx.notify()
                    },
                )),
            );
        }
        if let Some(p) = self.project() {
            left = left.child(heading(p.name.clone()).truncate().max_w(px(if compact {
                134.
            } else {
                260.
            })));
            let branch = self
                .git
                .data
                .as_ref()
                .map(|g| {
                    if g.branch == "HEAD" {
                        short(&g.head, 8)
                    } else {
                        g.branch.clone()
                    }
                })
                .or_else(|| p.repo.as_ref().map(|r| r.default_branch.clone()));
            if let Some(branch) = branch
                && !compact
            {
                left = left.child(
                    control("current-branch", "Worktrees")
                        .text_color(rgb(MUTED))
                        .px(px(6.))
                        .max_w(px(180.))
                        .gap(px(5.))
                        .child(glyph("git-branch", 14.))
                        .child(div().truncate().child(branch))
                        .child(glyph("chevron-down", 12.))
                        .on_click(
                            cx.listener(|this, _, w, cx| this.toggle_panel(Panel::Source, w, cx)),
                        ),
                );
            }
            if self.readonly() {
                left = left.child(dim("Read only"))
            }
        } else {
            left = left.child(dim("Workspace").font_weight(FontWeight::MEDIUM));
        }
        let mut tools = row().gap(px(4.)).flex_shrink_0();
        if self.project().is_some() {
            for p in [
                Panel::Agents,
                Panel::Files,
                Panel::Source,
                Panel::Boards,
                Panel::Environment,
                Panel::People,
                Panel::Terminal,
                Panel::Preview,
            ] {
                let mut tool = icon_button(format!("tab-{}", p.icon()), p.title(), p.icon())
                    .w(px(31.))
                    .when(self.panel == p, |e| {
                        e.bg(rgba(SELECT)).text_color(rgb(ACCENT))
                    })
                    .on_click(cx.listener(move |this, _, w, cx| this.toggle_panel(p, w, cx)));
                let count = match p {
                    Panel::Source => self.git.data.as_ref().map_or(0, |git| git.changes.len()),
                    Panel::Agents => self
                        .workspace
                        .threads
                        .iter()
                        .filter(|t| t.running())
                        .count(),
                    _ => 0,
                };
                if count > 0 {
                    tool = tool
                        .w_auto()
                        .px(px(7.))
                        .gap(px(3.))
                        .child(dim(count.to_string()).text_color(rgb(MINT)));
                }
                tools = tools.child(tool);
            }
        }
        if !rail {
            tools = tools.child(
                icon_button("top-settings", "Settings", "settings").on_click(
                    cx.listener(|this, _, w, cx| this.toggle_panel(Panel::Settings, w, cx)),
                ),
            )
        }
        row()
            .w_full()
            .h(px(TOP))
            .px(px(19.))
            .gap(px(8.))
            .flex_shrink_0()
            .border_b_1()
            .border_color(rgba(LINE))
            .child(left)
            .child(tools)
    }
    fn welcome(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let loaded = !self.projects.is_empty();
        let login = self.workspace.identity.is_some();
        let mut landing = col().w_full().max_w(px(500.)).px(px(32.)).gap(px(13.));
        landing=landing.child(mark(59.)).child(div().text_size(px(30.)).line_height(px(38.)).font_weight(FontWeight::SEMIBOLD).text_color(rgb(FG)).child(if loaded{"Choose a project"}else{"Open a project"}))
            .child(label(if loaded{"Select a project in the sidebar or open a Git folder on this device."}else{"Start with a local Git folder, or connect GitHub to browse repositories before cloning them."}).text_size(px(15.)).line_height(px(23.)).text_color(rgb(MUTED)))
            .child(row().mt(px(10.)).gap(px(10.)).flex_wrap()
                .child(primary("open-folder","Open folder","folder-open").h(px(37.)).px(px(14.)).on_click(cx.listener(|this,_,w,cx|this.choose_path("add",w,cx))))
                .when(!login,|el|el.child(button("connect-github","Connect GitHub","github").h(px(37.)).px(px(14.)).on_click(cx.listener(|this,_,w,cx|{this.account.tab=0;this.open_panel(Panel::Settings,w,cx)}))))
                .when(loaded,|el|el.child(button("find-project","Find project","search").h(px(37.)).on_click(cx.listener(|this,_,w,cx|{this.rail=true;this.open_panel(Panel::Closed,w,cx);this.fields.focus("search",w,cx)})))))
            .child(row().mt(px(19.)).gap(px(8.)).child(dot(if self.ready{MINT}else{AMBER})).child(dim(if !self.ready{"Starting the local engine…".to_owned()}else if self.workspace.hardware.providers.is_empty(){"No agent CLIs found. Open Settings to connect one.".into()}else{format!("{}  ·  {}",self.workspace.hardware.name,self.workspace.hardware.providers.iter().map(|p|provider_label(p)).collect::<Vec<_>>().join(", "))})));
        col()
            .flex_1()
            .w_full()
            .justify_center()
            .items_center()
            .pb(px(43.))
            .child(landing)
    }
    fn overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let surface = || {
            col()
                .absolute()
                .inset_0()
                .bg(rgba(0x070710b0))
                .occlude()
                .items_center()
                .justify_center()
                .p(px(32.))
        };
        if let Some(error) = &self.fatal {
            return Some(
                surface()
                    .child(
                        glass()
                            .w(px(420.))
                            .p(px(24.))
                            .gap(px(14.))
                            .child(heading("Torque couldn’t start"))
                            .child(label(error.clone()))
                            .child(
                                button("quit", "Quit Torque", "").on_click(|_, _, cx| cx.quit()),
                            ),
                    )
                    .into_any_element(),
            );
        }
        if let Some(photo) = &self.zoom {
            return Some(
                surface()
                    .id("zoom")
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.zoom = None;
                        cx.notify()
                    }))
                    .child(
                        img(photo.source.clone())
                            .size_full()
                            .object_fit(ObjectFit::Contain),
                    )
                    .into_any_element(),
            );
        }
        if let Some(a) = self.approvals.front() {
            let key = a.id.clone();
            let deny = key.clone();
            if let Some(options) = &a.options {
                let mut choices = col().gap(px(6.)).id("answers").overflow_y_scroll();
                for (index, answer) in options.iter().enumerate() {
                    let answer = answer.clone();
                    let id = key.clone();
                    choices = choices.child(
                        option(
                            format!("answer-{index}"),
                            answer.clone(),
                            "message-square",
                            false,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"approve","id":id,"answer":answer}), cx)
                        })),
                    );
                }
                return Some(surface().child(glass().w(px(514.)).max_h(px(520.)).p(px(22.)).gap(px(13.))
                    .child(heading(a.title.clone()))
                    .child(label(a.detail.clone()).line_height(px(20.)))
                    .child(choices)
                    .child(self.fields.input("answer"))
                    .child(row().justify_end().gap(px(8.))
                        .child(button("skip","Skip","").on_click(cx.listener(move |this,_,_,cx| {
                            this.issue(json!({"op":"approve","id":deny,"allow":false}),cx)
                        })))
                        .child(primary("reply","Send answer","arrow-up").on_click(cx.listener(move |this,_,_,cx| {
                            let answer=this.fields.get("answer",cx);
                            if !answer.trim().is_empty() {
                                this.issue(json!({"op":"approve","id":key,"answer":answer}),cx)
                            }
                        })))
                    )).into_any_element());
            }
            return Some(
                surface()
                    .child(
                        glass()
                            .w(px(514.))
                            .max_h(px(480.))
                            .p(px(20.))
                            .gap(px(14.))
                            .child(heading(a.title.clone()))
                            .child(
                                inset().id("detail").overflow_y_scroll().child(
                                    label(short(&a.detail, 18000))
                                        .font_family(MONO)
                                        .text_size(px(12.)),
                                ),
                            )
                            .child(
                                row()
                                    .justify_end()
                                    .gap(px(8.))
                                    .child(button("deny", "Deny", "").on_click(cx.listener(
                                        move |this, _, _, cx| {
                                            this.issue(
                                                json!({"op":"approve","id":deny,"allow":false}),
                                                cx,
                                            )
                                        },
                                    )))
                                    .child(primary("allow", "Allow once", "check").on_click(
                                        cx.listener(move |this, _, _, cx| {
                                            this.issue(
                                                json!({"op":"approve","id":key,"allow":true}),
                                                cx,
                                            )
                                        }),
                                    )),
                            ),
                    )
                    .into_any_element(),
            );
        }
        if let Some(c) = &self.confirm {
            return Some(
                surface()
                    .child(
                        glass()
                            .w(px(445.))
                            .p(px(22.))
                            .gap(px(13.))
                            .child(heading(c.title.clone()).text_size(px(16.)))
                            .child(label(c.detail.clone()).line_height(px(20.)))
                            .child(
                                row()
                                    .justify_end()
                                    .gap(px(8.))
                                    .mt(px(6.))
                                    .child(button("no", "Cancel", "").on_click(cx.listener(
                                        |this, _, _, cx| {
                                            this.confirm = None;
                                            cx.notify()
                                        },
                                    )))
                                    .child(primary("yes", c.button.clone(), "").on_click(
                                        cx.listener(|this, _, _, cx| {
                                            if let Some(confirm) = this.confirm.take() {
                                                this.issue(confirm.command, cx)
                                            }
                                        }),
                                    )),
                            ),
                    )
                    .into_any_element(),
            );
        }
        None
    }
    fn escape(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(current) = self.approvals.front() {
            self.issue(json!({"op":"approve","id":current.id,"allow":false}), cx);
            return;
        }
        if self.zoom.take().is_some() || self.confirm.take().is_some() {
            cx.notify();
            return;
        }
        if self.popup != Popup::None {
            self.popup = Popup::None;
            cx.notify();
            return;
        }
        if self.panel != Panel::Closed {
            self.open_panel(Panel::Closed, w, cx)
        } else {
            self.notice = None;
            cx.notify()
        }
    }
}

impl Render for Torque {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let width = w.viewport_size().width.as_f32();
        let rail = self.rail && (self.panel == Panel::Closed || width > 1160.);
        let total = width - if rail { RAIL } else { 0. };
        let inspector = if self.panel == Panel::Closed {
            0.
        } else if matches!(self.panel, Panel::Preview | Panel::Boards) {
            (total * 0.53).max(380.)
        } else {
            (total * 0.42).clamp(356., 485.)
        };
        let content = total - inspector;
        let mut center = col().flex_1().h_full().relative();
        if let Some((error, message)) = &self.notice {
            let color = if *error { RED } else { MINT };
            center = center.child(
                row()
                    .w_full()
                    .flex_shrink_0()
                    .px(px(18.))
                    .py(px(7.))
                    .gap(px(9.))
                    .bg(rgba(if *error { 0xe670770f } else { 0x77e0bb0d }))
                    .child(
                        glyph(
                            if *error {
                                "circle-alert"
                            } else {
                                "circle-check"
                            },
                            15.,
                        )
                        .text_color(rgb(color)),
                    )
                    .child(label(short(message, 500)).text_color(rgb(color)).flex_1())
                    .child(icon_button("dismiss", "Dismiss", "x").on_click(cx.listener(
                        |this, _, _, cx| {
                            this.notice = None;
                            cx.notify()
                        },
                    ))),
            );
        }
        if self.project().is_some() {
            center = center.child(self.conversation(content, cx));
            if !self.readonly() {
                center = center.child(self.composer_view(content, w, cx));
            }
        } else {
            center = center.child(self.welcome(cx));
        }
        let mut body = row().items_stretch().flex_1().min_h_0().child(center);
        if self.panel != Panel::Closed {
            body = body.child(self.inspector(inspector, w, cx));
        }
        let mut root = row()
            .id("torque")
            .size_full()
            .items_stretch()
            .relative()
            .overflow_hidden()
            .text_size(px(14.))
            .text_color(rgb(FG))
            .track_focus(&self.focus)
            .key_context("Torque")
            .on_action(cx.listener(|this, _: &OpenProject, w, cx| this.choose_path("add", w, cx)))
            .on_action(cx.listener(|this, _: &ToggleRail, _, cx| {
                this.rail = !this.rail;
                cx.notify()
            }))
            .on_action(cx.listener(|this, _: &SearchProjects, w, cx| {
                this.rail = true;
                this.open_panel(Panel::Closed, w, cx);
                this.fields.focus("search", w, cx)
            }))
            .on_action(
                cx.listener(|this, _: &NewConversation, _, cx| this.issue(json!({"op":"new"}), cx)),
            )
            .on_action(
                cx.listener(|this, _: &Preferences, w, cx| {
                    this.toggle_panel(Panel::Settings, w, cx)
                }),
            )
            .on_action(cx.listener(|this, _: &Terminal, w, cx| {
                if this.project().is_some() {
                    this.toggle_panel(Panel::Terminal, w, cx)
                }
            }))
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, w, cx| {
                if ev.keystroke.key == "escape" {
                    this.escape(w, cx);
                    cx.stop_propagation()
                } else if this.popup == Popup::Mention {
                    this.mention_key(ev, w, cx)
                }
            }))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| {
                for path in paths.paths() {
                    this.issue(
                        json!({"op":if path.is_dir(){"add"}else{"attach"},"path":path}),
                        cx,
                    )
                }
            }));
        if rail {
            root = root.child(self.sidebar(cx));
        }
        root.child(
            col()
                .flex_1()
                .h_full()
                .bg(rgb(CANVAS))
                .child(self.topbar(rail, total < 820., cx))
                .child(body),
        )
        .children(self.overlay(cx))
    }
}

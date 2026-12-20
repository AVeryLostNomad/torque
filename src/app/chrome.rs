use super::*;
use gpui::{
    base::motion::Presence,
    component::{hover_card::HoverCard, tooltip::Tooltip},
};

const SORTS: [(&str, &str, &str); 4] = [
    ("recent", "Recent activity", "clock"),
    ("active", "Running agents first", "activity"),
    ("name", "Name A–Z", "arrow-down-a-z"),
    ("name-desc", "Name Z–A", "arrow-up-z-a"),
];
/// Conversations listed under a project before "Show more".
const RECENT: usize = 5;

/// A menu that drops in from its anchor and fades out the same way.
fn floating(menu: Div, progress: f32, top: f32) -> Div {
    menu.absolute()
        .top(px(top - (1. - progress) * 8.))
        .opacity(progress)
}

impl Torque {
    fn running(&self, project: &str) -> Vec<&str> {
        let mut providers = Vec::new();
        for thread in self.chats(project) {
            if let Some(agent) = thread.agent.as_ref().filter(|a| a.state == "running")
                && !providers.contains(&agent.provider.as_str())
            {
                providers.push(agent.provider.as_str());
            }
        }
        providers
    }
    fn matches(&self, project: &Project, query: &str) -> bool {
        query.is_empty()
            || project.name.to_lowercase().contains(query)
            || project.group.to_lowercase().contains(query)
            || self
                .chats(&project.id)
                .iter()
                .any(|t| t.title.to_lowercase().contains(query))
    }
    /// Projects in the sidebar, in the order the saved sort asks for.
    pub(super) fn sidebar_projects(&self, cx: &App) -> Vec<&Project> {
        let query = self.fields.get("search", cx).trim().to_lowercase();
        let mut result = self
            .projects
            .iter()
            .filter(|p| p.listed() && self.matches(p, &query))
            .collect::<Vec<_>>();
        let recent = |p: &Project| self.chats(&p.id).first().map_or(0, |t| t.at);
        let name = |p: &Project| p.title().to_lowercase();
        match self.prefs().sort.as_str() {
            "name" => result.sort_by_key(|p| name(p)),
            "name-desc" => result.sort_by_key(|p| std::cmp::Reverse(name(p))),
            "active" => result.sort_by(|a, b| {
                (self.running(&b.id).len(), recent(b), name(a)).cmp(&(
                    self.running(&a.id).len(),
                    recent(a),
                    name(b),
                ))
            }),
            _ => result.sort_by(|a, b| (recent(b), name(a)).cmp(&(recent(a), name(b)))),
        }
        result
    }
    fn groups(&self) -> Vec<&str> {
        let mut groups = self
            .projects
            .iter()
            .filter(|p| p.listed() && !p.group.is_empty())
            .map(|p| p.group.as_str())
            .collect::<Vec<_>>();
        groups.sort_unstable();
        groups.dedup();
        groups
    }
    fn group_color(&self, group: &str) -> Option<u32> {
        self.prefs().colors.get(group).and_then(|name| swatch(name))
    }
    pub(super) fn set_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let group = self.fields.get("group", cx);
        self.assign_group(group.trim().to_owned(), window, cx);
    }
    fn assign_group(&mut self, group: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.projects.iter().any(|p| p.id == self.menu) {
            self.issue(
                json!({"op":"layout","id":self.menu,"group":group,"hidden":false}),
                cx,
            );
        }
        self.fields.set("group", "", window, cx);
        self.set_popup(Popup::None, cx);
    }
    fn available(&self, cx: &App) -> Vec<&Project> {
        let query = self.fields.get("repo", cx).trim().to_lowercase();
        let mut repos = self
            .projects
            .iter()
            .filter(|p| !p.listed() && p.repo.is_some() && p.name.to_lowercase().contains(&query))
            .collect::<Vec<_>>();
        repos.sort_by_key(|p| p.name.to_lowercase());
        repos
    }
    pub(super) fn add_first_repo(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.available(cx).first().map(|p| p.id.clone()) {
            self.add_repo(id, cx)
        }
    }
    fn add_repo(&mut self, id: String, cx: &mut Context<Self>) {
        self.issue(json!({"op":"addRepo","id":id}), cx);
        self.set_popup(Popup::None, cx);
    }
    fn toggle_menu(
        &mut self,
        popup: Popup,
        target: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.popup == popup && self.menu == target {
            return self.set_popup(Popup::None, cx);
        }
        self.menu = target;
        match popup {
            Popup::Add => {
                self.fields.set("repo", "", w, cx);
                self.fields.focus("repo", w, cx)
            }
            Popup::Project => self.fields.set("group", "", w, cx),
            _ => {}
        }
        self.set_popup(popup, cx);
    }

    fn sort_menu(&self, progress: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let current = self.prefs().sort.as_str();
        let mut menu = floating(glass(), progress, 138.)
            .id("sort-menu")
            .occlude()
            .right(px(12.))
            .w(px(236.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.popup == Popup::Sort {
                    this.set_popup(Popup::None, cx)
                }
            }))
            .child(eyebrow("Sort projects").px(px(9.)).py(px(6.)));
        for (key, title, icon) in SORTS {
            let selected = current == key || current.is_empty() && key == "recent";
            menu = menu.child(
                option(format!("sort-{key}"), title, icon, selected)
                    .when(selected, |el| {
                        el.child(glyph("check", 14.).text_color(rgb(ACCENT)))
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.update_prefs(|prefs| prefs.sort = key.into(), cx);
                        this.set_popup(Popup::None, cx)
                    })),
            );
        }
        menu
    }
    fn add_menu(&self, progress: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let repos = self.available(cx);
        let signed_in = self.workspace.identity.is_some();
        let mut list = col()
            .id("add-repos")
            .gap(px(2.))
            .max_h(px(308.))
            .overflow_y_scroll();
        for p in repos.iter().take(80) {
            let id = p.id.clone();
            let private = p.repo.as_ref().is_some_and(|r| r.private);
            list = list.child(
                option(
                    format!("add-{id}"),
                    p.title().to_owned(),
                    if private { "lock-keyhole" } else { "github" },
                    false,
                )
                .when_some(p.owner(), |el, owner| {
                    el.child(dim(owner.to_owned()).max_w(px(110.)).truncate())
                })
                .on_click(cx.listener(move |this, _, _, cx| this.add_repo(id.clone(), cx))),
            );
        }
        floating(glass(), progress, 138.)
            .id("add-menu")
            .occlude()
            .left(px(12.))
            .right(px(12.))
            .gap(px(4.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.popup == Popup::Add {
                    this.set_popup(Popup::None, cx)
                }
            }))
            .child(eyebrow("Add a project").px(px(9.)).pt(px(6.)))
            .child(
                option("add-folder", "Open a Git folder…", "folder-open", false)
                    .child(kbd(if cfg!(target_os = "macos") {
                        "⌘O"
                    } else {
                        "Ctrl O"
                    }))
                    .on_click(cx.listener(|this, _, w, cx| {
                        this.set_popup(Popup::None, cx);
                        this.choose_path("add", w, cx)
                    })),
            )
            .child(rule().my(px(2.)))
            .child(
                row()
                    .px(px(9.))
                    .child(eyebrow("From GitHub"))
                    .child(space())
                    .when(signed_in, |el| {
                        el.child(
                            icon_button("refresh-projects", "Refresh repositories", "refresh-cw")
                                .size(px(24.))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"refresh"}), cx)
                                })),
                        )
                    }),
            )
            .when(signed_in, |el| {
                el.child(self.fields.input("repo").cleanable(true))
                    .child(list)
                    .when(repos.is_empty(), |el| {
                        el.child(
                            dim(if self.fields.get("repo", cx).trim().is_empty() {
                                "Every repository you can access is already here."
                            } else {
                                "No matching repository."
                            })
                            .p(px(9.)),
                        )
                    })
            })
            .when(!signed_in, |el| {
                el.child(
                    option("add-connect", "Connect GitHub…", "github", false).on_click(
                        cx.listener(|this, _, w, cx| {
                            this.account.tab = 0;
                            this.open_panel(Panel::Settings, w, cx)
                        }),
                    ),
                )
            })
    }
    /// Group, ring color and removal for one project, opened in place.
    fn project_editor(&self, project: &Project, cx: &mut Context<Self>) -> Div {
        let id = project.id.clone();
        let local = project.local;
        let mut groups = row().gap(px(4.)).flex_wrap();
        for group in self.groups() {
            let name = group.to_owned();
            groups = groups.child(
                control(format!("group-{id}-{group}"), name.clone())
                    .h(px(26.))
                    .px(px(9.))
                    .rounded_full()
                    .gap(px(6.))
                    .bg(rgba(TINT))
                    .when(project.group == group, |el| {
                        picked(el).text_color(rgb(ACCENT))
                    })
                    .child(dot(self.group_color(group).unwrap_or(FAINT)))
                    .child(name.clone())
                    .on_click(
                        cx.listener(move |this, _, w, cx| this.assign_group(name.clone(), w, cx)),
                    ),
            );
        }
        if !project.group.is_empty() {
            groups = groups.child(
                control(format!("ungroup-{id}"), "Remove from group")
                    .h(px(26.))
                    .px(px(9.))
                    .rounded_full()
                    .text_color(rgb(MUTED))
                    .child("No group")
                    .on_click(
                        cx.listener(|this, _, w, cx| this.assign_group(String::new(), w, cx)),
                    ),
            );
        }
        inset()
            .mx(px(4.))
            .mb(px(6.))
            .child(eyebrow("Group"))
            .child(groups)
            .child(
                row()
                    .gap(px(6.))
                    .child(div().flex_1().child(self.fields.input("group")))
                    .child(
                        icon_button(format!("save-group-{id}"), "Move to this group", "check")
                            .on_click(cx.listener(|this, _, w, cx| this.set_group(w, cx))),
                    ),
            )
            .child(
                button(
                    format!("remove-project-{id}"),
                    "Remove from sidebar",
                    "trash",
                )
                .text_color(rgb(RED))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_popup(Popup::None, cx);
                    this.prompt(
                        "Remove this project from the sidebar?",
                        if local {
                            "Its folder, branches and conversations stay on disk. Open the folder again to bring it back."
                        } else {
                            "Its conversations and checkouts are kept. Add it again from the + menu at any time."
                        },
                        "Remove",
                        json!({"op":"removeProject","id":id}),
                        cx,
                    )
                })),
            )
    }
    fn swatches(&self, group: &str, cx: &mut Context<Self>) -> Div {
        let current = self.prefs().colors.get(group).cloned().unwrap_or_default();
        let mut choices = row().gap(px(7.)).px(px(10.)).pb(px(8.)).pt(px(2.));
        for (name, color) in SWATCHES.into_iter().chain([("", FAINT)]) {
            let group = group.to_owned();
            let title = if name.is_empty() { "No color" } else { name };
            choices = choices.child(
                control(format!("swatch-{group}-{name}"), title)
                    .size(px(20.))
                    .rounded_full()
                    .justify_center()
                    .border_2()
                    .border_color(rgb(color))
                    .when(current == name, |el| el.bg(rgba((color << 8) | 0x66)))
                    .when(name.is_empty(), |el| {
                        el.child(glyph("x", 10.).text_color(rgb(FAINT)))
                    })
                    .tooltip(move |w, c| Tooltip::new(title).build(w, c))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let group = group.clone();
                        this.update_prefs(
                            |prefs| {
                                if name.is_empty() {
                                    prefs.colors.remove(&group);
                                } else {
                                    prefs.colors.insert(group, name.into());
                                }
                            },
                            cx,
                        );
                        this.set_popup(Popup::None, cx)
                    })),
            );
        }
        choices
    }
    fn chat_row(&self, project: &str, thread: &Thread, cx: &mut Context<Self>) -> Div {
        let selected = project == self.workspace.project && thread.id == self.workspace.thread;
        let running = thread.agent.as_ref().filter(|a| a.state == "running");
        let pid = project.to_owned();
        let tid = thread.id.clone();
        let remove = tid.clone();
        let title = thread.title.clone();
        // The last turn's harness, model, device and usage, without opening the chat.
        let hint = match &thread.agent {
            Some(agent) => {
                let mut hint = format!("{title}\n{}", provider_label(&agent.provider));
                if agent.model != "default" {
                    hint.push_str(&format!(" · {}", agent.model));
                }
                hint.push_str(&format!(" on {}", agent.device));
                if let Some(usage) = &agent.usage {
                    hint.push_str(&format!("\n{usage}"));
                }
                hint
            }
            None => title.clone(),
        };
        let lead = if let Some(agent) = running {
            pulse(
                SharedString::from(format!("live-{tid}")),
                row().child(
                    glyph(provider_icon(&agent.provider), 14.)
                        .text_color(rgb(provider_tone(&agent.provider))),
                ),
            )
            .into_any_element()
        } else {
            glyph(
                if thread.card.is_some() {
                    "panel-top"
                } else if thread.origin.is_some() {
                    "git-fork"
                } else if thread.tree {
                    "git-branch"
                } else {
                    "message-square"
                },
                14.,
            )
            .text_color(rgb(if selected { ACCENT } else { FAINT }))
            .into_any_element()
        };
        let key = SharedString::from(format!("chat-{tid}"));
        row()
            .group(key.clone())
            .w_full()
            .flex_shrink_0()
            .child(
                control(format!("thread-{tid}"), title.clone())
                    .flex_1()
                    .min_w_0()
                    .h(px(30.))
                    .pl(px(9.))
                    .pr(px(5.))
                    .gap(px(9.))
                    .rounded(px(10.))
                    .aria_selected(selected)
                    .text_color(rgb(if selected { FG } else { MUTED }))
                    .when(selected, picked)
                    .child(lead)
                    .child(div().flex_1().truncate().child(title))
                    .child(
                        div()
                            .font_family(MONO)
                            .text_size(px(10.))
                            .text_color(rgb(if running.is_some() { MINT } else { FAINT }))
                            .group_hover(key.clone(), |s| s.opacity(0.))
                            .child(if running.is_some() {
                                "live".to_owned()
                            } else {
                                ago(thread.at)
                            }),
                    )
                    .tooltip(move |w, c| Tooltip::new(hint.clone()).build(w, c))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"open","project":pid,"id":tid}), cx)
                    })),
            )
            .when(!self.readonly() || project != self.workspace.project, |el| {
                let pid = project.to_owned();
                el.child(
                    icon_button(format!("delete-{remove}"), "Delete conversation", "trash")
                        .occlude()
                        .absolute()
                        .right(px(3.))
                        .size(px(24.))
                        .opacity(0.)
                        .group_hover(key, |s| s.opacity(1.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.prompt(
                                "Delete this conversation?",
                                "It disappears for everyone on the project. Its branch is kept; a clean worktree is removed.",
                                "Delete",
                                json!({"op":"deleteThread","id":remove,"project":pid}),
                                cx,
                            )
                        })),
                )
            })
    }
    fn project_block(
        &self,
        p: &Project,
        ring: Option<u32>,
        query: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let active = p.id == self.workspace.project;
        let id = p.id.clone();
        let folded = query.is_empty() && self.prefs().folded.contains(&p.id);
        let chats = self.chats(&p.id);
        let live = self.running(&p.id);
        let tone = ring.unwrap_or(if active { ACCENT } else { MUTED });
        let key = SharedString::from(format!("project-{id}"));
        let icon = if p.repo.as_ref().is_some_and(|r| r.private) {
            "lock-keyhole"
        } else if p.local {
            "folder"
        } else {
            "github"
        };
        let mut indicators = row().gap(px(4.)).flex_shrink_0();
        for provider in &live {
            indicators = indicators.child(pulse(
                SharedString::from(format!("live-{id}-{provider}")),
                row().child(
                    glyph(provider_icon(provider), 13.).text_color(rgb(provider_tone(provider))),
                ),
            ));
        }
        let open = id.clone();
        let fold = id.clone();
        let fresh = id.clone();
        let manage = id.clone();
        let title = p.title().to_owned();
        let trigger =
            control(format!("open-{id}"), p.name.clone())
                .w_full()
                .h(px(34.))
                .pl(px(4.))
                .pr(px(4.))
                .gap(px(8.))
                .child(tile(24., tone).rounded(px(8.)).child(glyph(icon, 13.)))
                .child(
                    div()
                        .flex_1()
                        .truncate()
                        .text_size(px(13.5))
                        .text_color(rgb(if active { FG } else { TEXT }))
                        .font_weight(if active {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .child(title),
                )
                .child(indicators)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.issue(json!({"op":"project","id":open}), cx)
                }));
        // Who the repository belongs to, shown on hover instead of in the row.
        let owner = p.owner().map(str::to_owned);
        let name = p.title().to_owned();
        let repo = p.repo.clone();
        let role = p.role.clone();
        let local = p.local;
        let editing = self.popup == Popup::Project && self.menu == p.id;
        // The card would cover the editor it shares a row with.
        let card = if editing {
            div().flex_1().min_w_0().child(trigger).into_any_element()
        } else {
            HoverCard::new(SharedString::from(format!("about-{id}")))
                .appearance(false)
                .anchor(Anchor::TopLeft)
                .open_delay(Duration::from_millis(650))
                .close_delay(Duration::from_millis(80))
                .trigger_style(StyleRefinement::default().flex_1().min_w_0())
                .trigger(trigger)
                .content(move |_, w, cx| {
                    let enter = appear("about-card", 220, w, cx);
                    let source = match (&owner, &repo) {
                        (Some(owner), Some(_)) => format!("github.com/{owner}"),
                        _ if local => "This device".to_owned(),
                        _ => "GitHub".to_owned(),
                    };
                    let mut facts = row().gap(px(6.)).flex_wrap();
                    if let Some(repo) = &repo {
                        facts = facts
                            .child(kbd(if repo.private { "private" } else { "public" }))
                            .child(kbd(repo.default_branch.clone()));
                    } else {
                        facts = facts.child(kbd("local folder"));
                    }
                    if !role.is_empty() {
                        facts = facts.child(kbd(role.clone()));
                    }
                    rise(glass(), enter, 6.)
                        .w(px(262.))
                        .p(px(13.))
                        .gap(px(9.))
                        .child(
                            row()
                                .gap(px(10.))
                                .child(tile(34., CYAN).child(glyph(
                                    if local && repo.is_none() {
                                        "folder"
                                    } else {
                                        "github"
                                    },
                                    17.,
                                )))
                                .child(
                                    col()
                                        .flex_1()
                                        .child(heading(name.clone()).truncate())
                                        .child(dim(source).truncate()),
                                ),
                        )
                        .when_some(
                            repo.as_ref()
                                .map(|r| r.description.clone())
                                .filter(|d| !d.is_empty()),
                            |el, text| el.child(label(short(&text, 180)).text_color(rgb(MUTED))),
                        )
                        .child(facts)
                })
                .into_any_element()
        };
        let head = row()
            .group(key.clone())
            .w_full()
            .rounded(px(12.))
            .flex_shrink_0()
            .child(
                icon_button(
                    format!("fold-{id}"),
                    if folded {
                        "Show conversations"
                    } else {
                        "Hide conversations"
                    },
                    if folded {
                        "chevron-right"
                    } else {
                        "chevron-down"
                    },
                )
                .size(px(20.))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let id = fold.clone();
                    this.update_prefs(
                        |prefs| {
                            if let Some(i) = prefs.folded.iter().position(|p| p == &id) {
                                prefs.folded.remove(i);
                            } else {
                                prefs.folded.push(id);
                            }
                        },
                        cx,
                    )
                })),
            )
            .child(card)
            .child(
                row()
                    .occlude()
                    .absolute()
                    .right(px(2.))
                    .gap(px(1.))
                    .rounded_full()
                    .bg(rgb(0x1c1f28))
                    .opacity(0.)
                    .group_hover(key, |s| s.opacity(1.))
                    .when(p.role != "viewer", |el| {
                        el.child(
                            icon_button(format!("new-{id}"), "New conversation", "square-pen")
                                .size(px(26.))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.issue(json!({"op":"open","project":fresh,"id":""}), cx)
                                })),
                        )
                    })
                    .child(
                        icon_button(format!("manage-{id}"), "Group and options", "ellipsis")
                            .size(px(26.))
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.toggle_menu(Popup::Project, manage.clone(), w, cx)
                            })),
                    ),
            );
        let mut block = col().w_full().flex_shrink_0().child(head);
        let editing = reveal(
            SharedString::from(format!("edit-{id}")),
            editing,
            260,
            w,
            cx,
        );
        if editing > 0.001 {
            block = block.child(unfold(
                SharedString::from(format!("editor-{id}")),
                editing,
                self.project_editor(p, cx),
            ));
        }
        let shown = reveal(
            SharedString::from(format!("chats-{id}")),
            !folded,
            280,
            w,
            cx,
        );
        if shown <= 0.001 {
            return block;
        }
        let needle = (!query.is_empty() && !p.name.to_lowercase().contains(query)).then_some(query);
        let listed = chats
            .iter()
            .filter(|t| needle.is_none_or(|q| t.title.to_lowercase().contains(q)))
            .collect::<Vec<_>>();
        let all = !query.is_empty() || self.more.contains(&p.id);
        let mut rows = col().w_full().pl(px(22.)).gap(px(1.)).flex_shrink_0();
        if active && self.workspace.thread.is_empty() && p.role != "viewer" {
            rows = rows.child(
                row()
                    .h(px(30.))
                    .pl(px(9.))
                    .gap(px(9.))
                    .rounded(px(10.))
                    .border_1()
                    .text_color(rgb(FG))
                    .text_size(px(13.))
                    .map(picked)
                    .child(glyph("square-pen", 14.).text_color(rgb(ACCENT)))
                    .child("New conversation"),
            );
        }
        let mut extra = col().w_full().gap(px(1.));
        let mut hidden = 0;
        for (index, thread) in listed.iter().enumerate() {
            let pinned = active && thread.id == self.workspace.thread;
            if index < RECENT || pinned {
                rows = rows.child(self.chat_row(&p.id, thread, cx));
            } else {
                hidden += 1;
                extra = extra.child(self.chat_row(&p.id, thread, cx));
            }
        }
        if hidden > 0 {
            let more = reveal(SharedString::from(format!("more-{id}")), all, 300, w, cx);
            if more > 0.001 {
                rows = rows.child(unfold(
                    SharedString::from(format!("extra-{id}")),
                    more,
                    extra,
                ));
            }
            if query.is_empty() {
                let toggle = id.clone();
                rows = rows.child(
                    control(
                        format!("more-{id}"),
                        if all { "Show fewer" } else { "Show more" },
                    )
                    .h(px(26.))
                    .pl(px(9.))
                    .gap(px(9.))
                    .text_size(px(12.))
                    .text_color(rgb(FAINT))
                    .child(glyph(if all { "chevron-up" } else { "chevron-down" }, 13.))
                    .child(if all {
                        "Show fewer".to_owned()
                    } else {
                        format!("Show {hidden} more")
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.more.remove(&toggle) {
                            this.more.insert(toggle.clone());
                        }
                        cx.notify()
                    })),
                );
            }
        }
        if listed.is_empty() && !(active && self.workspace.thread.is_empty()) {
            rows = rows.child(
                dim(if query.is_empty() {
                    "No conversations yet"
                } else {
                    "No matching conversations"
                })
                .text_color(rgb(FAINT))
                .pl(px(9.))
                .py(px(5.)),
            );
        }
        block.child(unfold(
            SharedString::from(format!("list-{id}")),
            shown,
            rows.pb(px(4.)),
        ))
    }
    fn group_block(
        &self,
        group: &str,
        members: &[&Project],
        query: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let color = self.group_color(group);
        let tone = color.unwrap_or(FAINT);
        let collapsed = query.is_empty() && self.prefs().collapsed.iter().any(|g| g == group);
        let live = members.iter().any(|p| !self.running(&p.id).is_empty());
        let name = group.to_owned();
        let palette = group.to_owned();
        let key = SharedString::from(format!("group-{group}"));
        let head = row()
            .group(key.clone())
            .w_full()
            .flex_shrink_0()
            .child(
                control(format!("collapse-{group}"), group.to_owned())
                    .flex_1()
                    .min_w_0()
                    .h(px(30.))
                    .px(px(8.))
                    .gap(px(8.))
                    .aria_expanded(!collapsed)
                    .child(
                        glyph(
                            if collapsed {
                                "chevron-right"
                            } else {
                                "chevron-down"
                            },
                            13.,
                        )
                        .text_color(rgb(tone)),
                    )
                    .child(
                        div()
                            .size(px(10.))
                            .rounded_full()
                            .border_2()
                            .border_color(rgb(tone)),
                    )
                    .child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_size(px(12.5))
                            .text_color(rgb(if color.is_some() { tone } else { TEXT }))
                            .child(group.to_owned()),
                    )
                    .child(dim(members.len().to_string()).text_color(rgb(FAINT)))
                    .when(live, |el| {
                        el.child(pulse(
                            SharedString::from(format!("live-group-{group}")),
                            row().child(dot(MINT)),
                        ))
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let group = name.clone();
                        this.update_prefs(
                            |prefs| {
                                if let Some(i) = prefs.collapsed.iter().position(|g| g == &group) {
                                    prefs.collapsed.remove(i);
                                } else {
                                    prefs.collapsed.push(group);
                                }
                            },
                            cx,
                        )
                    })),
            )
            .child(
                icon_button(format!("color-{group}"), "Ring color", "palette")
                    .occlude()
                    .absolute()
                    .right(px(3.))
                    .size(px(24.))
                    .opacity(0.)
                    .group_hover(key, |s| s.opacity(1.))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.toggle_menu(Popup::Group, palette.clone(), w, cx)
                    })),
            );
        // The ring: one colored outline around everything the group holds.
        let mut block = col()
            .w_full()
            .flex_shrink_0()
            .rounded(px(16.))
            .border_1()
            .border_color(rgba(
                (tone << 8) | if color.is_some() { 0x8c } else { 0x2e },
            ))
            .bg(rgba(
                (tone << 8) | if color.is_some() { 0x0d } else { 0x05 },
            ))
            .p(px(3.))
            .child(head);
        let picking = reveal(
            SharedString::from(format!("colors-{group}")),
            self.popup == Popup::Group && self.menu == group,
            240,
            w,
            cx,
        );
        if picking > 0.001 {
            block = block.child(unfold(
                SharedString::from(format!("palette-{group}")),
                picking,
                self.swatches(group, cx),
            ));
        }
        let open = reveal(
            SharedString::from(format!("open-{group}")),
            !collapsed,
            320,
            w,
            cx,
        );
        if open > 0.001 {
            let mut body = col().w_full().gap(px(1.));
            for p in members {
                body = body.child(self.project_block(p, color, query, w, cx));
            }
            block = block.child(unfold(
                SharedString::from(format!("members-{group}")),
                open,
                body,
            ));
        }
        block
    }
    fn sidebar(&self, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let projects = self.sidebar_projects(cx);
        let query = self.fields.get("search", cx).trim().to_lowercase();
        let mut list = col()
            .id("projects")
            .flex_1()
            .gap(px(6.))
            .overflow_y_scroll()
            .px(px(8.))
            .pb(px(14.));
        if projects.is_empty() {
            let empty = !self.projects.iter().any(Project::listed);
            list = list.child(
                col()
                    .px(px(10.))
                    .py(px(12.))
                    .gap(px(10.))
                    .child(
                        dim(if empty {
                            "Add a project with + to start. Pick a GitHub repository or open any Git folder."
                        } else {
                            "Nothing matches that search."
                        })
                        .line_height(px(18.)),
                    )
                    .when(!empty, |el| {
                        el.child(button("clear-search", "Clear search", "x").on_click(
                            cx.listener(|this, _, w, cx| {
                                this.fields.set("search", "", w, cx);
                                cx.notify()
                            }),
                        ))
                    }),
            );
        }
        // Ungrouped projects lead; groups follow in the order their best member sorts.
        let mut order = Vec::<&str>::new();
        for p in &projects {
            if !order.contains(&p.group.as_str()) {
                order.push(&p.group)
            }
        }
        order.sort_by_key(|group| !group.is_empty());
        for group in order {
            let members = projects
                .iter()
                .copied()
                .filter(|p| p.group == group)
                .collect::<Vec<_>>();
            if group.is_empty() {
                let mut loose = col().w_full().gap(px(1.)).flex_shrink_0();
                for p in members {
                    loose = loose.child(self.project_block(p, None, &query, w, cx));
                }
                list = list.child(loose);
            } else {
                list = list.child(self.group_block(group, &members, &query, w, cx));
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
            .mx(px(12.))
            .pl(px(12.))
            .pr(px(10.))
            .h(px(36.))
            .flex_shrink_0()
            .rounded_full()
            .bg(rgba(WELL))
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
                e.child(kbd(if cfg!(target_os = "macos") {
                    "⌘K"
                } else {
                    "Ctrl K"
                }))
            });
        let sorting = reveal("menu-sort", self.popup == Popup::Sort, 200, w, cx);
        let adding = reveal("menu-add", self.popup == Popup::Add, 220, w, cx);
        pane()
            .w(px(RAIL))
            .flex_shrink_0()
            .h_full()
            .relative()
            .rounded(px(28.))
            .overflow_hidden()
            .child(
                row()
                    .h(px(56.))
                    .pl(px(18.))
                    .pr(px(10.))
                    .flex_shrink_0()
                    .gap(px(8.))
                    .when(cfg!(target_os = "macos"), |e| e.pl(px(84.)))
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
                    .pl(px(20.))
                    .pr(px(10.))
                    .mt(px(12.))
                    .mb(px(4.))
                    .h(px(30.))
                    .flex_shrink_0()
                    .gap(px(2.))
                    .child(eyebrow("Projects"))
                    .child(space())
                    .child(
                        icon_button("sort-projects", "Sort projects", "arrow-up-down")
                            .size(px(28.))
                            .when(self.popup == Popup::Sort, |el| el.text_color(rgb(ACCENT)))
                            .on_click(cx.listener(|this, _, w, cx| {
                                this.toggle_menu(Popup::Sort, String::new(), w, cx)
                            })),
                    )
                    .child(
                        icon_button("add-project", "Add a project", "plus")
                            .size(px(28.))
                            .when(self.popup == Popup::Add, |el| el.text_color(rgb(ACCENT)))
                            .on_click(cx.listener(|this, _, w, cx| {
                                this.toggle_menu(Popup::Add, String::new(), w, cx)
                            })),
                    ),
            )
            .child(list)
            .child(
                col().px(px(8.)).pb(px(8.)).gap(px(6.)).child(rule()).child(
                    row()
                        .gap(px(4.))
                        .child(
                            control("account", "Account and devices")
                                .flex_1()
                                .min_w_0()
                                .h(px(48.))
                                .px(px(6.))
                                .gap(px(10.))
                                .rounded(px(16.))
                                .child(tile(32., ACCENT).child(glyph(
                                    if self.workspace.identity.is_some() {
                                        "github"
                                    } else {
                                        "monitor"
                                    },
                                    16.,
                                )))
                                .child(
                                    col()
                                        .flex_1()
                                        .gap(px(1.))
                                        .child(
                                            label(account)
                                                .truncate()
                                                .text_color(rgb(FG))
                                                .font_weight(FontWeight::SEMIBOLD),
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
            .when(sorting > 0.001, |el| el.child(self.sort_menu(sorting, cx)))
            .when(adding > 0.001, |el| el.child(self.add_menu(adding, cx)))
    }
    fn topbar(&self, rail: bool, width: f32, cx: &mut Context<Self>) -> Div {
        // The tools never give way; the breadcrumb sheds detail as space runs out.
        let compact = width < 780.;
        let tiny = width < 500.;
        let mut left = row().min_w_0().gap(px(9.)).flex_1().overflow_hidden();
        if !rail {
            if cfg!(target_os = "macos") {
                left = left.pl(px(64.));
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
            left = left.child(
                heading(p.title().to_owned())
                    .truncate()
                    .flex_shrink_0()
                    .max_w(px(if compact { 130. } else { 230. })),
            );
            if !compact {
                let chat = self
                    .thread()
                    .map(|t| t.title.clone())
                    .unwrap_or_else(|| "New conversation".into());
                left = left
                    .child(glyph("chevron-right", 13.).text_color(rgb(FAINT)))
                    .child(dim(chat).truncate().min_w_0().text_size(px(13.)));
            }
            let git = self.git.data.as_ref();
            let branch = git
                .map(|g| {
                    if g.branch == "HEAD" {
                        short(&g.head, 8)
                    } else {
                        g.branch.clone()
                    }
                })
                .or_else(|| p.repo.as_ref().map(|r| r.default_branch.clone()));
            if let Some(branch) = branch
                && !tiny
            {
                let own = git.is_some_and(|g| g.own);
                let ahead = git.map_or(0, |g| g.ahead);
                left = left.child(
                    control("current-branch", "Source control")
                        .h(px(28.))
                        .px(px(9.))
                        // The conversation title gives way before the branch does.
                        .flex_shrink(if compact { 1. } else { 0. })
                        .min_w_0()
                        .max_w(px(if compact { 170. } else { 240. }))
                        .gap(px(6.))
                        .rounded_full()
                        .bg(rgba(TINT))
                        .text_size(px(12.))
                        .font_family(MONO)
                        .text_color(rgb(if own { ACCENT } else { MUTED }))
                        .child(glyph("git-branch", 13.))
                        .child(div().truncate().child(branch))
                        .when(ahead > 0, |el| el.child(format!("↑{ahead}")))
                        .on_click(
                            cx.listener(|this, _, w, cx| this.toggle_panel(Panel::Source, w, cx)),
                        ),
                );
            }
            if self.readonly() {
                left = left.child(kbd("read only"))
            }
        } else {
            left = left.child(dim("Workspace").font_weight(FontWeight::MEDIUM));
        }
        let mut tools = row().gap(px(2.)).flex_shrink_0();
        if self.project().is_some() {
            for p in [
                Panel::Files,
                Panel::Source,
                Panel::Boards,
                Panel::Environment,
                Panel::People,
                Panel::Terminal,
                Panel::Preview,
            ] {
                let mut tool = icon_button(format!("tab-{}", p.icon()), p.title(), p.icon())
                    .when(self.panel == p, |e| picked(e).text_color(rgb(ACCENT)))
                    .on_click(cx.listener(move |this, _, w, cx| this.toggle_panel(p, w, cx)));
                let count = match p {
                    Panel::Source => self.git.data.as_ref().map_or(0, |git| git.changes.len()),
                    _ => 0,
                };
                if count > 0 {
                    tool = tool
                        .w_auto()
                        .px(px(9.))
                        .gap(px(4.))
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
        pane()
            .flex_row()
            .items_center()
            .h(px(TOP))
            .flex_shrink_0()
            .rounded(px(24.))
            .pl(px(16.))
            .pr(px(9.))
            .gap(px(8.))
            .child(left)
            .child(tools)
    }
    fn welcome(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let loaded = self.projects.iter().any(Project::listed);
        let login = self.workspace.identity.is_some();
        let status = if !self.ready {
            "Starting the local engine…".to_owned()
        } else if self.workspace.hardware.providers.is_empty() {
            "No agent CLIs found. Open Settings to connect one.".into()
        } else {
            format!(
                "{}  ·  {}",
                self.workspace.hardware.name,
                self.workspace
                    .hardware
                    .providers
                    .iter()
                    .map(|p| provider_label(p))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };
        let landing = col()
            .w_full()
            .max_w(px(520.))
            .px(px(32.))
            .gap(px(13.))
            .child(mark(54.))
            .child(
                div()
                    .text_size(px(30.))
                    .line_height(px(38.))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(FG))
                    .child(if loaded {
                        "Pick up where you left off"
                    } else {
                        "Add your first project"
                    }),
            )
            .child(
                label(if loaded {
                    "Choose a conversation in the sidebar, or add another project."
                } else {
                    "Open any Git folder on this device, or connect GitHub and add a repository without cloning it first."
                })
                .text_size(px(15.))
                .line_height(px(23.))
                .text_color(rgb(MUTED)),
            )
            .child(
                row()
                    .mt(px(10.))
                    .gap(px(10.))
                    .flex_wrap()
                    .child(
                        primary("open-folder", "Open folder", "folder-open")
                            .h(px(40.))
                            .px(px(18.))
                            .on_click(cx.listener(|this, _, w, cx| this.choose_path("add", w, cx))),
                    )
                    .when(!login, |el| {
                        el.child(
                            button("connect-github", "Connect GitHub", "github")
                                .h(px(40.))
                                .px(px(16.))
                                .on_click(cx.listener(|this, _, w, cx| {
                                    this.account.tab = 0;
                                    this.open_panel(Panel::Settings, w, cx)
                                })),
                        )
                    })
                    .when(login, |el| {
                        el.child(
                            button("find-project", "Add from GitHub", "github")
                                .h(px(40.))
                                .px(px(16.))
                                .on_click(cx.listener(|this, _, w, cx| {
                                    this.rail = true;
                                    this.open_panel(Panel::Closed, w, cx);
                                    this.toggle_menu(Popup::Add, String::new(), w, cx)
                                })),
                        )
                    }),
            )
            .child(
                row()
                    .mt(px(19.))
                    .gap(px(8.))
                    .child(dot(if self.ready { MINT } else { AMBER }))
                    .child(dim(status)),
            );
        col()
            .flex_1()
            .w_full()
            .justify_center()
            .items_center()
            .pb(px(43.))
            .child(landing)
    }
    fn dialog(&self, cx: &mut Context<Self>) -> Option<(SharedString, Div)> {
        if let Some(error) = &self.fatal {
            return Some((
                "fatal".into(),
                glass()
                    .w(px(430.))
                    .child(heading("Torque couldn’t start").text_size(px(16.)))
                    .child(label(error.clone()))
                    .child(
                        row().justify_end().child(
                            button("quit", "Quit Torque", "").on_click(|_, _, cx| cx.quit()),
                        ),
                    ),
            ));
        }
        if let Some(a) = self.approvals.front() {
            let key = a.id.clone();
            let deny = key.clone();
            if let Some(options) = &a.options {
                let mut choices = col().gap(px(4.)).id("answers").overflow_y_scroll();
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
                return Some((
                    SharedString::from(format!("ask-{}", a.id)),
                    glass()
                        .w(px(520.))
                        .max_h(px(520.))
                        .child(heading(a.title.clone()).text_size(px(16.)))
                        .child(label(a.detail.clone()).line_height(px(20.)))
                        .child(choices)
                        .child(self.fields.input("answer"))
                        .child(
                            row()
                                .justify_end()
                                .gap(px(8.))
                                .child(button("skip", "Skip", "").on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.issue(
                                            json!({"op":"approve","id":deny,"allow":false}),
                                            cx,
                                        )
                                    },
                                )))
                                .child(primary("reply", "Send answer", "arrow-up").on_click(
                                    cx.listener(move |this, _, _, cx| {
                                        let answer = this.fields.get("answer", cx);
                                        if !answer.trim().is_empty() {
                                            this.issue(
                                                json!({"op":"approve","id":key,"answer":answer}),
                                                cx,
                                            )
                                        }
                                    }),
                                )),
                        ),
                ));
            }
            return Some((
                SharedString::from(format!("approve-{}", a.id)),
                glass()
                    .w(px(520.))
                    .max_h(px(480.))
                    .child(heading(a.title.clone()).text_size(px(16.)))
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
                                    this.issue(json!({"op":"approve","id":deny,"allow":false}), cx)
                                },
                            )))
                            .child(
                                primary("allow", "Allow once", "check").on_click(cx.listener(
                                    move |this, _, _, cx| {
                                        this.issue(
                                            json!({"op":"approve","id":key,"allow":true}),
                                            cx,
                                        )
                                    },
                                )),
                            ),
                    ),
            ));
        }
        let c = self.confirm.as_ref()?;
        Some((
            SharedString::from(format!("confirm-{}", c.title)),
            glass()
                .w(px(450.))
                .child(heading(c.title.clone()).text_size(px(16.)))
                .child(
                    label(c.detail.clone())
                        .line_height(px(20.))
                        .text_color(rgb(MUTED)),
                )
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
                        .child(primary("yes", c.button.clone(), "").on_click(cx.listener(
                            |this, _, _, cx| {
                                if let Some(confirm) = this.confirm.take() {
                                    this.issue(confirm.command, cx)
                                }
                            },
                        ))),
                ),
        ))
    }
    /// The scrim fades both ways; the dialog springs up as it arrives.
    fn overlay(&self, w: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let dialog = self.dialog(cx);
        let open = dialog.is_some() || self.zoom.is_some();
        let scrim = reveal("scrim", open, 220, w, cx);
        if scrim <= 0.001 {
            return None;
        }
        let mut surface = col()
            .id("scrim")
            .absolute()
            .inset_0()
            .bg(rgba(0x04050900 | (scrim * 178.) as u32))
            .items_center()
            .justify_center()
            .p(px(32.));
        if open {
            surface = surface.occlude();
        }
        if let Some(photo) = &self.zoom {
            surface = surface
                .cursor_pointer()
                .on_click(cx.listener(|this, _, _, cx| {
                    this.zoom = None;
                    cx.notify()
                }))
                .child(
                    img(photo.source.clone())
                        .size_full()
                        .object_fit(ObjectFit::Contain),
                );
        } else if let Some((key, dialog)) = dialog {
            let enter = Presence::new(key, true)
                .transition(spring(340))
                .sample(w, cx)
                .progress;
            surface = surface.child(
                dialog
                    .rounded(px(30.))
                    .p(px(24.))
                    .gap(px(14.))
                    .opacity(enter.clamp(0., 1.))
                    .mt(px((1. - enter) * 14.)),
            );
        }
        Some(surface.into_any_element())
    }
    fn toast(&self, w: &mut Window, cx: &mut Context<Self>) -> Option<Div> {
        let shown = reveal("toast", self.notice.is_some(), 260, w, cx);
        let (error, message) = self.notice.as_ref().or(self.last_notice.as_ref())?;
        if shown <= 0.001 {
            return None;
        }
        let color = if *error { RED } else { MINT };
        Some(
            row()
                .absolute()
                .top(px(TOP + GAP + 10. - (1. - shown) * 10.))
                .left_0()
                .right_0()
                .justify_center()
                .opacity(shown)
                .child(
                    glass()
                        .occlude()
                        .flex_row()
                        .items_center()
                        .max_w(px(560.))
                        .rounded(px(18.))
                        .py(px(7.))
                        .pl(px(13.))
                        .pr(px(7.))
                        .gap(px(9.))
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
                        .child(label(short(message, 500)).text_color(rgb(FG)).flex_1())
                        .child(
                            icon_button("dismiss", "Dismiss", "x")
                                .size(px(24.))
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.notice = None;
                                    cx.notify()
                                })),
                        ),
                ),
        )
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
        if self.step_back() {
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
        if self.panel != Panel::Closed {
            self.shown_panel = self.panel;
        }
        if self.popup.composer() {
            self.shown_popup = self.popup;
        }
        if self.notice.is_some() {
            self.last_notice.clone_from(&self.notice);
        }
        let width = w.viewport_size().width.as_f32();
        let rail = self.rail && (self.panel == Panel::Closed || width > 1180.);
        let total = width - if rail { RAIL + GAP } else { 0. } - 2. * GAP;
        if self.panel != Panel::Closed {
            self.panel_width = if self.panel.wide() || self.reading() {
                (total * 0.53).max(380.)
            } else {
                (total * 0.42).clamp(360., 490.)
            };
        }
        let open = self.panel != Panel::Closed;
        let content = total - if open { self.panel_width + GAP } else { 0. };
        // Both slideouts are clipped tracks: the card keeps its width and
        // slides, so nothing inside reflows while it moves.
        let rail_track = glide("rail", if rail { RAIL + GAP } else { 0. }, 420, w, cx);
        let panel_track = glide(
            "inspector",
            if open { self.panel_width + GAP } else { 0. },
            380,
            w,
            cx,
        );
        let mut center = col().flex_1().h_full().relative().gap(px(GAP));
        center = center.child(self.topbar(rail, content, cx));
        if self.project().is_some() {
            center = center.child(self.conversation(content, w, cx));
            if !self.readonly() {
                center = center.child(self.composer_view(content, w, cx));
            }
        } else {
            center = center.child(self.welcome(cx));
        }
        center = center.children(self.toast(w, cx));
        let mut body = row()
            .size_full()
            .items_stretch()
            .p(px(GAP))
            .when(rail_track > 0.5, |el| {
                el.child(
                    row()
                        .w(px(rail_track))
                        .h_full()
                        .flex_shrink_0()
                        .justify_end()
                        .overflow_hidden()
                        .opacity((rail_track / RAIL).clamp(0., 1.))
                        .child(
                            div()
                                .w(px(RAIL + GAP))
                                .h_full()
                                .flex_shrink_0()
                                .pr(px(GAP))
                                .child(self.sidebar(w, cx)),
                        ),
                )
            })
            .child(center);
        if panel_track > 0.5 {
            body = body.child(
                row()
                    .w(px(panel_track))
                    .h_full()
                    .flex_shrink_0()
                    .overflow_hidden()
                    .opacity((panel_track / self.panel_width.max(1.)).clamp(0., 1.))
                    .child(
                        div()
                            .w(px(self.panel_width + GAP))
                            .h_full()
                            .flex_shrink_0()
                            .pl(px(GAP))
                            .child(self.inspector(self.panel_width, w, cx)),
                    ),
            );
        }
        div()
            .id("torque")
            .size_full()
            .relative()
            .overflow_hidden()
            .bg(rgb(CANVAS))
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
            .on_action(cx.listener(|this, _: &NewConversation, _, cx| {
                if this.project().is_some() {
                    this.issue(json!({"op":"new"}), cx)
                }
            }))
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
            }))
            // Colored light behind the glass.
            .child(haze(0.12, 0.1, MAGENTA, 0x52))
            .child(haze(0.9, 0.14, CYAN, 0x42))
            .child(haze(0.66, 0.98, ACCENT, 0x24))
            .child(haze(0.04, 0.94, 0xb400ff, 0x42))
            .child(body)
            .children(self.overlay(w, cx))
    }
}

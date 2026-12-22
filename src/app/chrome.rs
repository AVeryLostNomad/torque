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

/// What a drawer slides on: opaque enough that the conversation it covers
/// does not show through the panel's glass, and solid to the pointer.
fn drawer() -> Div {
    div()
        .absolute()
        .occlude()
        .rounded(px(28.))
        .bg(rgba(0x0c0e14f5))
        .shadow(vec![shade(-18., 30., 80., -18., 0x000000cc, false)])
}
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
            .filter(|p| self.show_project(p) && self.matches(p, &query))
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
    pub(super) fn groups(&self) -> Vec<&str> {
        let mut groups = self
            .projects
            .iter()
            .filter(|p| self.show_project(p) && !p.group.is_empty())
            .map(|p| p.group.as_str())
            .collect::<Vec<_>>();
        groups.sort_unstable();
        groups.dedup();
        groups
    }
    pub(super) fn group_color(&self, group: &str) -> Option<u32> {
        self.prefs().colors.get(group).and_then(|name| swatch(name))
    }
    pub(super) fn set_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let group = self.fields.get("group", cx);
        self.assign_group(group.trim().to_owned(), window, cx);
    }
    pub(super) fn assign_group(
        &mut self,
        group: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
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
    pub(super) fn toggle_menu(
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
            Popup::Project => self.prepare_project_menu(w, cx),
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
                option("add-folder", "Open a folder…", "folder-open", false)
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
    fn swatches(&self, group: &str, cx: &mut Context<Self>) -> Div {
        let current = self.prefs().colors.get(group).cloned().unwrap_or_default();
        let target = group.to_owned();
        let pick = move |this: &mut Self, name: &'static str, cx: &mut Context<Self>| {
            let group = target.clone();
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
        };
        project_menu::palette(group, &current, "No color", cx, pick)
            .px(px(10.))
            .pb(px(8.))
            .pt(px(2.))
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
                row().child(provider_glyph(&agent.provider, 14.)),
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
                    hover_actions(key).child(
                        icon_button(format!("delete-{remove}"), "Delete conversation", "trash")
                            .size(px(24.))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.prompt(
                                    "Delete this conversation?",
                                    "It disappears for everyone on the project. Its branch is kept; a clean worktree is removed.",
                                    "Delete",
                                    json!({"op":"deleteThread","id":remove,"project":pid}),
                                    cx,
                                )
                            })),
                    ),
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
        // Its own color comes before its group's ring.
        let tone = p
            .tone()
            .or(ring)
            .unwrap_or(if active { ACCENT } else { MUTED });
        let key = SharedString::from(format!("project-{id}"));
        let icon = p.mark();
        let mut indicators = row().gap(px(4.)).flex_shrink_0();
        for provider in &live {
            indicators = indicators.child(pulse(
                SharedString::from(format!("live-{id}-{provider}")),
                row().child(provider_glyph(provider, 13.)),
            ));
        }
        let open = id.clone();
        let fold = id.clone();
        let fresh = id.clone();
        let manage = id.clone();
        let context = id.clone();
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
        let (chosen, own) = (p.chosen_icon(), p.tone().unwrap_or(CYAN));
        let editing = self.popup == Popup::Project && self.menu == p.id;
        // The card would cover the menu that hangs from the same row.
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
                                .child(tile(34., own).child(glyph(
                                    chosen.unwrap_or(if local && repo.is_none() {
                                        "folder"
                                    } else {
                                        "github"
                                    }),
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
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, _, w, cx| this.open_project_menu(&context, w, cx)),
            )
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
                hover_actions(key)
                    .right(px(2.))
                    // The menu hangs from these: they stay while it is open.
                    .when(editing, |el| el.opacity(1.))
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
                        icon_button(format!("manage-{id}"), "Icon, color and group", "ellipsis")
                            .size(px(26.))
                            .relative()
                            .when(editing, |el| el.text_color(rgb(ACCENT)))
                            .children(self.project_anchor(&p.id, false))
                            .on_click(cx.listener(move |this, _, w, cx| {
                                this.toggle_menu(Popup::Project, manage.clone(), w, cx)
                            })),
                    ),
            );
        let block = col().w_full().flex_shrink_0().child(head);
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
                hover_actions(key).child(
                    icon_button(format!("color-{group}"), "Ring color", "palette")
                        .size(px(24.))
                        .on_click(cx.listener(move |this, _, w, cx| {
                            this.toggle_menu(Popup::Group, palette.clone(), w, cx)
                        })),
                ),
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
            // A project's menu hangs from its row and would be left behind.
            .on_scroll(cx.listener(|this, _, _, cx| this.close_project_menu(cx)))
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
                            "Start a new project, open a folder or choose a repository on GitHub."
                        } else {
                            "Nothing matches that search."
                        })
                        .line_height(px(18.)),
                    )
                    .when(!empty, |el| {
                        el.child(
                            button("clear-search", "Clear search", "x").on_click(cx.listener(
                                |this, _, w, cx| {
                                    this.fields.set("search", "", w, cx);
                                    cx.notify()
                                },
                            )),
                        )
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
        let switching = reveal("menu-accounts", self.popup == Popup::Accounts, 200, w, cx);
        col()
            .w(px(RAIL))
            .flex_shrink_0()
            .h_full()
            .relative()
            .child(
                row()
                    .h(px(56.))
                    .pl(px(18.))
                    .pr(px(10.))
                    .flex_shrink_0()
                    .gap(px(8.))
                    // The window's traffic lights sit in this corner.
                    .when(cfg!(target_os = "macos"), |e| e.pl(px(86.)))
                    .child(mark(20.))
                    .child(heading("Torque").text_size(px(15.)))
                    .child(space())
                    .child(
                        icon_button("hide-rail", "Collapse sidebar", "panel-left-close").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.set_popup(Popup::None, cx);
                                this.update_prefs(|prefs| prefs.slim = true, cx)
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
                        icon_button("new-project", "New Project", "plus")
                            .size(px(28.))
                            .on_click(cx.listener(|this, _, w, cx| this.new_project(w, cx))),
                    )
                    .child(
                        icon_button("sort-projects", "Sort projects", "arrow-up-down")
                            .size(px(28.))
                            .when(self.popup == Popup::Sort, |el| el.text_color(rgb(ACCENT)))
                            .on_click(cx.listener(|this, _, w, cx| {
                                this.toggle_menu(Popup::Sort, String::new(), w, cx)
                            })),
                    )
                    .child(
                        icon_button(
                            "add-project",
                            "Open a folder or add from GitHub",
                            "folder-open",
                        )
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
                        .id("account-zone")
                        .gap(px(4.))
                        // Resting the pointer here is enough to see the accounts.
                        .on_hover(cx.listener(|this, over: &bool, _, cx| {
                            this.over_account.0 = *over;
                            this.hover_accounts(cx)
                        }))
                        .child(
                            control("account", "Accounts")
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
                                .when(self.popup == Popup::Accounts, picked)
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.set_popup(Popup::Accounts, cx)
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
            .when(switching > 0.001, |el| {
                el.child(self.account_menu(switching, cx))
            })
    }
    /// Opens the account menu when the pointer rests on the account row, and
    /// puts it away shortly after the pointer has left both the row and the menu.
    fn hover_accounts(&mut self, cx: &mut Context<Self>) {
        if self.popup != Popup::Accounts {
            // A menu that was closed by a click never reported the pointer leaving.
            self.over_account.1 = false
        }
        let (row, menu) = self.over_account;
        if row && self.popup == Popup::None {
            self.set_popup(Popup::Accounts, cx)
        } else if !row && !menu && self.popup == Popup::Accounts {
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(260))
                    .await;
                let _ = this.update(cx, |this, cx| {
                    if this.over_account == (false, false) && this.popup == Popup::Accounts {
                        this.set_popup(Popup::None, cx)
                    }
                });
            })
            .detach();
        }
    }
    /// The accounts signed in on this device: switch, add another, sign out.
    fn account_menu(&self, progress: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut menu = glass()
            .id("account-menu")
            .absolute()
            .occlude()
            .left(px(8.))
            .right(px(8.))
            .bottom(px(70. - (1. - progress) * 8.))
            .opacity(progress)
            .p(px(6.))
            .gap(px(2.))
            .on_hover(cx.listener(|this, over: &bool, _, cx| {
                this.over_account.1 = *over;
                this.hover_accounts(cx)
            }))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if this.popup == Popup::Accounts && !this.over_account.0 {
                    this.set_popup(Popup::None, cx)
                }
            }))
            .child(eyebrow("Accounts").px(px(9.)).py(px(6.)));
        if self.workspace.accounts.is_empty() {
            menu = menu.child(
                row()
                    .h(px(44.))
                    .px(px(8.))
                    .gap(px(10.))
                    .child(tile(30., MUTED).child(glyph("monitor", 15.)))
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .child(label("Local workspace").text_color(rgb(FG)))
                            .child(dim("Not signed in to GitHub").text_size(px(11.))),
                    ),
            );
        }
        for account in &self.workspace.accounts {
            let (id, leave) = (account.id.clone(), account.id.clone());
            let (active, name) = (account.active, account.login.clone());
            let group = SharedString::from(format!("account-row-{}", account.id));
            menu = menu.child(
                control(format!("switch-{}", account.id), account.login.clone())
                    .group(group.clone())
                    .relative()
                    .w_full()
                    .h(px(44.))
                    .px(px(8.))
                    .gap(px(10.))
                    .rounded(px(13.))
                    .when(active, picked)
                    .child(
                        tile(30., if active { ACCENT } else { MUTED }).child(glyph("github", 15.)),
                    )
                    .child(
                        col()
                            .flex_1()
                            .min_w_0()
                            .child(
                                label(account.login.clone())
                                    .truncate()
                                    .text_color(rgb(FG))
                                    .font_weight(FontWeight::SEMIBOLD),
                            )
                            .child(
                                dim(if active {
                                    "Signed in · active"
                                } else {
                                    "Signed in · click to switch"
                                })
                                .text_size(px(11.)),
                            ),
                    )
                    .when(active, |el| {
                        el.child(glyph("check", 14.).text_color(rgb(ACCENT)))
                    })
                    .child(
                        hover_actions(group).right(px(if active { 30. } else { 6. })).child(
                            icon_button(format!("leave-{}", account.id), "Sign out", "log-out")
                                .size(px(28.))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.set_popup(Popup::None, cx);
                                    this.prompt(
                                        format!("Sign out of {name}?"),
                                        "This device forgets that account. Your local checkouts and encrypted history stay on disk.",
                                        "Sign out",
                                        json!({"op": "removeAccount", "id": leave}),
                                        cx,
                                    )
                                })),
                        ),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.set_popup(Popup::None, cx);
                        if !active {
                            this.issue(json!({"op": "switchAccount", "id": id}), cx)
                        }
                    })),
            );
        }
        menu.child(rule().my(px(4.)))
            .child(
                option("add-account", "Add account", "plus", false).on_click(cx.listener(
                    |this, _, w, cx| {
                        this.account.tab = 0;
                        this.account.joining = this.workspace.identity.is_some();
                        this.open_panel(Panel::Settings, w, cx)
                    },
                )),
            )
            .child(
                option("manage-account", "Account and devices", "settings-2", false).on_click(
                    cx.listener(|this, _, w, cx| {
                        this.account.tab = 1;
                        this.open_panel(Panel::Settings, w, cx)
                    }),
                ),
            )
    }
    /// The sidebar folded down to its essentials: one tile per project, and
    /// the same add, settings and account controls underneath.
    fn slim_rail(&self, cx: &mut Context<Self>) -> Div {
        let mut tiles = col()
            .id("rail-projects")
            .flex_1()
            .w_full()
            .items_center()
            .gap(px(7.))
            .py(px(4.))
            .overflow_y_scroll()
            .on_scroll(cx.listener(|this, _, _, cx| this.close_project_menu(cx)));
        for p in self.sidebar_projects(cx) {
            let id = p.id.clone();
            let context = p.id.clone();
            let active = p.id == self.workspace.project;
            let editing = self.popup == Popup::Project && self.menu == p.id;
            let live = self.running(&p.id);
            let ring = (!p.group.is_empty())
                .then(|| self.group_color(&p.group))
                .flatten();
            let tone = p
                .tone()
                .or(ring)
                .unwrap_or(if active { ACCENT } else { MUTED });
            let initials = p
                .title()
                .split(|c: char| !c.is_alphanumeric())
                .filter(|word| !word.is_empty())
                .take(2)
                .filter_map(|word| word.chars().next())
                .collect::<String>()
                .to_uppercase();
            let name = if p.group.is_empty() {
                p.name.clone()
            } else {
                format!("{} · {}", p.name, p.group)
            };
            tiles = tiles.child(
                control(format!("rail-{id}"), p.name.clone())
                    .size(px(44.))
                    .rounded(px(15.))
                    .justify_center()
                    .relative()
                    .aria_selected(active)
                    .when(active, picked)
                    .child(match p.chosen_icon() {
                        Some(icon) => tile(34., tone).child(glyph(icon, 17.)),
                        None => tile(34., tone)
                            .font_weight(FontWeight::BOLD)
                            .text_size(px(12.))
                            .child(initials),
                    })
                    .children(self.project_anchor(&p.id, true))
                    // There is no row to hold a `…` here: the menu is a right-click away.
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, _, w, cx| this.open_project_menu(&context, w, cx)),
                    )
                    .when_some(live.first(), |el, provider| {
                        el.child(div().absolute().top(px(2.)).right(px(2.)).child(pulse(
                            SharedString::from(format!("rail-live-{id}")),
                            row().child(dot(provider_tone(provider))),
                        )))
                    })
                    // Its name would sit on the menu that opens beside it.
                    .when(!editing, |el| {
                        el.tooltip(move |w, c| Tooltip::new(name.clone()).build(w, c))
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"project","id":id}), cx)
                    })),
            );
        }
        col()
            .w(px(SLIM))
            .flex_shrink_0()
            .h_full()
            .items_center()
            .gap(px(4.))
            .pb(px(10.))
            .pt(px(12.))
            .child(
                icon_button("show-rail", "Expand sidebar", "panel-left-open").on_click(
                    cx.listener(|this, _, _, cx| this.update_prefs(|prefs| prefs.slim = false, cx)),
                ),
            )
            .child(rule().w(px(34.)).my(px(4.)))
            .child(tiles)
            .child(
                icon_button("rail-new-project", "New Project", "plus")
                    .on_click(cx.listener(|this, _, w, cx| this.new_project(w, cx))),
            )
            .child(
                icon_button(
                    "rail-add",
                    "Open a folder or add from GitHub",
                    "folder-open",
                )
                .on_click(cx.listener(|this, _, w, cx| {
                    this.update_prefs(|prefs| prefs.slim = false, cx);
                    this.open_panel(Panel::Closed, w, cx);
                    this.toggle_menu(Popup::Add, String::new(), w, cx)
                })),
            )
            .child(
                icon_button("rail-search", "Search projects and chats", "search").on_click(
                    cx.listener(|this, _, w, cx| {
                        this.update_prefs(|prefs| prefs.slim = false, cx);
                        this.open_panel(Panel::Closed, w, cx);
                        this.fields.focus("search", w, cx)
                    }),
                ),
            )
            .child(
                icon_button("rail-settings", "Settings", "settings").on_click(cx.listener(
                    |this, _, w, cx| {
                        this.account.tab = 0;
                        this.toggle_panel(Panel::Settings, w, cx)
                    },
                )),
            )
            .child(
                control("rail-account", "Account and devices")
                    .size(px(44.))
                    .rounded(px(15.))
                    .justify_center()
                    .relative()
                    .child(tile(32., ACCENT).child(glyph(
                        if self.workspace.identity.is_some() {
                            "github"
                        } else {
                            "monitor"
                        },
                        16.,
                    )))
                    .child(div().absolute().bottom(px(3.)).right(px(3.)).child(dot(
                        if self.workspace.connected || self.workspace.hub.is_empty() {
                            MINT
                        } else {
                            AMBER
                        },
                    )))
                    .tooltip(|w, c| Tooltip::new("Account and devices").build(w, c))
                    .on_click(cx.listener(|this, _, w, cx| {
                        this.account.tab = 1;
                        this.open_panel(Panel::Settings, w, cx)
                    })),
            )
    }
    /// A breadcrumb that opens a switcher. It reports where it sits so the
    /// menu can open right under it.
    fn crumb(
        &self,
        id: &'static str,
        name: &'static str,
        menu: Popup,
        first: bool,
        cx: &mut Context<Self>,
    ) -> Control {
        let spot = self.crumbs.clone();
        control(id, name)
            .h(px(30.))
            .pl(px(8.))
            .pr(px(6.))
            .gap(px(5.))
            .rounded(px(10.))
            .min_w_0()
            .relative()
            .aria_expanded(self.popup == menu)
            .when(self.popup == menu, |el| el.bg(rgba(TINT_STRONG)))
            .child(
                canvas(
                    move |bounds, _, _| {
                        let (project, chat) = spot.get();
                        let x = bounds.origin.x.as_f32();
                        spot.set(if first { (x, chat) } else { (project, x) })
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full(),
            )
            .on_click(cx.listener(move |this, _, w, cx| {
                if this.popup == menu {
                    return this.set_popup(Popup::None, cx);
                }
                this.pick = 0;
                this.fields.set("switch", "", w, cx);
                this.fields.focus("switch", w, cx);
                this.set_popup(menu, cx)
            }))
    }
    /// Rows the open switcher offers, after filtering: id, title, detail,
    /// whether it is the current one, and the harness running in it.
    fn switch_rows(&self, cx: &App) -> Vec<(String, String, String, bool, Option<String>)> {
        let query = self.fields.get("switch", cx).trim().to_lowercase();
        let matches = |text: &str| query.is_empty() || text.to_lowercase().contains(&query);
        if self.shown_switch == Popup::Projects {
            self.projects
                .iter()
                .filter(|p| self.show_project(p) && (matches(&p.name) || matches(&p.group)))
                .map(|p| {
                    (
                        p.id.clone(),
                        p.title().to_owned(),
                        p.owner()
                            .map(str::to_owned)
                            .unwrap_or_else(|| p.group.clone()),
                        p.id == self.workspace.project,
                        self.running(&p.id).first().map(|s| (*s).to_owned()),
                    )
                })
                .collect()
        } else {
            let mut rows = Vec::new();
            if !self.readonly() && matches("New conversation") {
                rows.push((
                    String::new(),
                    "New conversation".to_owned(),
                    String::new(),
                    self.workspace.thread.is_empty(),
                    None,
                ));
            }
            rows.extend(
                self.chats(&self.workspace.project)
                    .iter()
                    .filter(|t| matches(&t.title))
                    .map(|t| {
                        (
                            t.id.clone(),
                            t.title.clone(),
                            ago(t.at),
                            t.id == self.workspace.thread,
                            t.agent
                                .as_ref()
                                .filter(|a| a.state == "running")
                                .map(|a| a.provider.clone()),
                        )
                    }),
            );
            rows
        }
    }
    fn switch_to(&mut self, id: String, cx: &mut Context<Self>) {
        let command = if self.popup == Popup::Projects {
            json!({"op":"project","id":id})
        } else {
            json!({"op":"open","project":self.workspace.project,"id":id})
        };
        self.set_popup(Popup::None, cx);
        self.issue(command, cx);
    }
    /// Enter takes the highlighted row.
    pub(super) fn switch_first(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let rows = self.switch_rows(cx);
        if let Some(row) = rows.get(self.pick.min(rows.len().saturating_sub(1))) {
            self.switch_to(row.0.clone(), cx)
        }
    }
    fn switcher(&self, progress: f32, left: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let projects = self.shown_switch == Popup::Projects;
        let rows = self.switch_rows(cx);
        let pick = self.pick.min(rows.len().saturating_sub(1));
        let mut list = col()
            .id("switch-list")
            .gap(px(2.))
            .max_h(px(336.))
            .overflow_y_scroll();
        for (index, (id, title, detail, current, live)) in rows.iter().enumerate() {
            let target = id.clone();
            let project = projects
                .then(|| self.projects.iter().find(|p| &p.id == id))
                .flatten();
            let icon = if projects {
                project.and_then(Project::chosen_icon).unwrap_or("folder")
            } else if id.is_empty() {
                "square-pen"
            } else {
                "message-square"
            };
            let tone =
                project
                    .and_then(Project::tone)
                    .unwrap_or(if *current { ACCENT } else { FAINT });
            list = list.child(
                option(format!("switch-{index}"), title.clone(), "", index == pick)
                    .h(px(36.))
                    .child(match live {
                        Some(provider) => pulse(
                            SharedString::from(format!("switch-live-{index}")),
                            row().child(provider_glyph(provider, 14.)),
                        )
                        .into_any_element(),
                        None => glyph(icon, 14.).text_color(rgb(tone)).into_any_element(),
                    })
                    .child(
                        dim(detail.clone())
                            .flex_shrink_0()
                            .max_w(px(120.))
                            .truncate()
                            .text_color(rgb(FAINT)),
                    )
                    .when(*current, |el| {
                        el.child(glyph("check", 14.).text_color(rgb(MINT)))
                    })
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.switch_to(target.clone(), cx)),
                    ),
            );
        }
        floating(glass(), progress, TOP + 6.)
            .id("switcher")
            .occlude()
            .left(px(left.max(0.)))
            .w(px(340.))
            .gap(px(4.))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                if matches!(this.popup, Popup::Projects | Popup::Chats) {
                    this.set_popup(Popup::None, cx)
                }
            }))
            .child(
                row()
                    .px(px(9.))
                    .pt(px(6.))
                    .child(eyebrow(if projects {
                        "Switch project"
                    } else {
                        "Conversations in this project"
                    }))
                    .child(space())
                    .child(kbd("↑↓"))
                    .child(div().w(px(4.)))
                    .child(kbd("↵")),
            )
            .child(
                row()
                    .mx(px(3.))
                    .pl(px(11.))
                    .pr(px(6.))
                    .h(px(36.))
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(rgba(WELL))
                    .border_1()
                    .border_color(rgba(LINE))
                    .gap(px(6.))
                    .child(glyph("search", 14.).text_color(rgb(MUTED)))
                    .child(
                        div().flex_1().child(
                            self.fields
                                .input("switch")
                                .appearance(false)
                                .bordered(false)
                                .cleanable(true),
                        ),
                    ),
            )
            .child(list)
            .when(rows.is_empty(), |el| {
                el.child(dim("Nothing matches.").p(px(9.)))
            })
    }
    fn topbar(&self, width: f32, w: &mut Window, cx: &mut Context<Self>) -> Div {
        // The tools never give way; the breadcrumb sheds detail as space runs out.
        let compact = width < 780.;
        let tiny = width < 500.;
        let mut left = row().min_w_0().gap(px(2.)).flex_1().overflow_hidden();
        if let Some(p) = self.project() {
            left = left.child(
                self.crumb("crumb-project", "Switch project", Popup::Projects, true, cx)
                    .flex_shrink_0()
                    .max_w(px(if compact { 150. } else { 250. }))
                    // The tile its user gave it, as in the sidebar.
                    .when(p.dressed(), |el| {
                        el.child(
                            tile(20., p.tone().unwrap_or(ACCENT))
                                .rounded(px(7.))
                                .mr(px(2.))
                                .child(glyph(p.mark(), 11.)),
                        )
                    })
                    .child(heading(p.title().to_owned()).truncate())
                    .child(glyph("chevrons-up-down", 12.).text_color(rgb(FAINT))),
            );
            if !compact {
                let chat = self
                    .thread()
                    .map(|t| t.title.clone())
                    .unwrap_or_else(|| "New conversation".into());
                left = left
                    .child(glyph("chevron-right", 13.).text_color(rgb(FAINT)))
                    .child(
                        self.crumb("crumb-chat", "Switch conversation", Popup::Chats, false, cx)
                            .flex_shrink(1.)
                            .text_color(rgb(MUTED))
                            .child(div().truncate().min_w_0().child(chat))
                            .child(glyph("chevrons-up-down", 12.).text_color(rgb(FAINT))),
                    );
            }
            left = left.child(div().w(px(5.)).flex_shrink_0());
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
            if p.local && !tiny && (git.is_none() || !compact) {
                left = left.child(
                    self.sync_action("header-sync", p, cx)
                        .h(px(27.))
                        .px(px(9.))
                        .text_size(px(12.))
                        .text_color(rgb(CYAN)),
                );
            }
            if self.readonly() {
                left = left.child(kbd("read only"))
            }
        } else {
            left = left.child(dim("Workspace").font_weight(FontWeight::MEDIUM));
        }
        let mut tools = row().gap(px(2.)).flex_shrink_0();
        // Someone is waiting on an answer in a conversation that is not open.
        if let Some(a) = self
            .approvals
            .iter()
            .find(|a| !a.thread.is_empty() && self.waiting().is_none_or(|w| w.id != a.id))
        {
            let (project, thread) = (a.project.clone(), a.thread.clone());
            tools = tools.child(
                button("go-waiting", "Needs your answer", "message-square")
                    .h(px(28.))
                    .mr(px(4.))
                    .text_color(rgb(AMBER))
                    .border_color(rgba((AMBER << 8) | 0x59))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"open","project":project,"id":thread}), cx)
                    })),
            );
        }
        if self.project().is_some() {
            for p in [
                Panel::History,
                Panel::Files,
                Panel::Source,
                Panel::Boards,
                Panel::Environment,
                Panel::People,
                Panel::Preview,
            ] {
                let mut tool = icon_button(format!("tab-{}", p.icon()), p.title(), p.icon())
                    .when(self.panel == p, |e| picked(e).text_color(rgb(ACCENT)))
                    .on_click(cx.listener(move |this, _, w, cx| this.toggle_panel(p, w, cx)));
                if p == Panel::History && !self.backups.is_empty() && !compact {
                    tool = tool.w_auto().px(px(9.)).gap(px(5.)).child(dim("History"));
                }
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
                if p == Panel::Source
                    && let Some(git) = self.git.data.as_ref().filter(|g| !g.incoming.is_empty())
                {
                    let badge = if git.incoming.len() == 1 {
                        format!("↓{}", git.incoming[0].behind)
                    } else {
                        "↓".to_string()
                    };
                    tool = tool
                        .w_auto()
                        .px(px(8.))
                        .gap(px(4.))
                        .child(dim(badge).text_color(rgb(CYAN)));
                }
                tools = tools.child(tool);
            }
            let busy = self.console.jobs.iter().any(|j| j.exit.is_none());
            tools = tools.child(
                icon_button("tab-terminal", "Terminal · Ctrl `", "square-terminal")
                    .when(self.dock, |e| picked(e).text_color(rgb(ACCENT)))
                    .when(busy && !self.dock, |e| e.text_color(rgb(MINT)))
                    .on_click(cx.listener(|this, _, w, cx| this.toggle_dock(w, cx))),
            );
            if !self.readonly() {
                tools = tools.child(self.run_button(width, w, cx));
            }
        }
        pane()
            .flex_row()
            .items_center()
            .h(px(TOP))
            .flex_shrink_0()
            .rounded(px(24.))
            .pl(px(8.))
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
                    "Start with an empty folder, open your own, or connect GitHub to work on a repository."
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
                        primary("welcome-new-project", "New Project", "plus")
                            .h(px(40.))
                            .px(px(18.))
                            .on_click(cx.listener(|this, _, w, cx| this.new_project(w, cx))),
                    )
                    .child(
                        button("open-folder", "Open folder", "folder-open")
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
                                    this.update_prefs(|prefs| prefs.slim = false, cx);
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
        if let Some(dialog) = self.setup_dialog(cx) {
            return Some(dialog);
        }
        if self.confirm.is_none() && self.changelog.open {
            return Some(("changelog".into(), self.changelog_dialog(cx)));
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
                                // Several commands can ride on one confirmation, in order.
                                match this.confirm.take().map(|confirm| confirm.command) {
                                    Some(Value::Array(commands)) => {
                                        for command in commands {
                                            this.issue(command, cx)
                                        }
                                    }
                                    Some(command) => this.issue(command, cx),
                                    None => {}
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
        if self.zoom.is_some() {
            surface = surface
                .on_click(cx.listener(|this, _, _, cx| {
                    this.zoom = None;
                    cx.notify()
                }))
                .child(self.image_viewer(w, cx));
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
    /// The banner for a release on its way: downloading, then ready to restart into.
    fn update_banner(&self, release: &Release, cx: &mut Context<Self>) -> Div {
        let version = release.version.clone();
        let ready = release.state == "ready";
        let installing = release.state == "installing";
        let (icon, text) = match release.state.as_str() {
            "ready" => (
                "sparkles",
                format!("Torque {version} is ready. Restart or quit once work finishes."),
            ),
            "installing" => ("rotate-cw", format!("Installing Torque {version}…")),
            _ => (
                "cloud-download",
                format!(
                    "Torque {version} is on its way · {}%",
                    (release.progress.clamp(0., 1.) * 100.) as u32
                ),
            ),
        };
        pane()
            .flex_row()
            .items_center()
            .w_full()
            .h(px(44.))
            .flex_shrink_0()
            .relative()
            .overflow_hidden()
            .rounded(px(18.))
            .border_color(rgba((ACCENT << 8) | 0x47))
            .pl(px(14.))
            .pr(px(6.))
            .gap(px(10.))
            .when(!ready && !installing, |el| {
                // The download fills the banner from the left.
                el.child(
                    div()
                        .absolute()
                        .left_0()
                        .top_0()
                        .bottom_0()
                        .w(relative(release.progress.clamp(0.02, 1.)))
                        .bg(rgba((ACCENT << 8) | 0x14)),
                )
            })
            .child(glyph(icon, 16.).text_color(rgb(ACCENT)))
            .child(self.banner_text(label(text).text_color(rgb(FG)).truncate()))
            .child(self.banner_notes(release, cx))
            .when(ready, |el| {
                el.child(
                    primary("install-update", "Restart to update", "rotate-cw")
                        .h(px(30.))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.issue(json!({"op":"installUpdate"}), cx)
                        })),
                )
            })
            .when(!installing, |el| {
                el.child(
                    icon_button("later-update", "Later", "x")
                        .size(px(28.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.skipped.clone_from(&version);
                            cx.notify()
                        })),
                )
            })
    }
    pub(super) fn toggle_slim(&mut self, cx: &mut Context<Self>) {
        self.set_popup(Popup::None, cx);
        self.update_prefs(|prefs| prefs.slim = !prefs.slim, cx)
    }
    /// Whether a press landed on the conversation rather than on the header,
    /// the sidebar or something floating: only that puts a drawer away. The
    /// header's buttons open and close drawers themselves.
    fn outside(&self, ev: &MouseDownEvent) -> bool {
        ev.position.x.as_f32() > self.edge
            && ev.position.y.as_f32() > TOP + GAP
            && self.popup == Popup::None
            && !self.on_prompt_popover(ev.position)
            && self.zoom.is_none()
            && self.fatal.is_none()
            && self.setup.is_none()
            && self.confirm.is_none()
            && !self.changelog.open
    }
    fn escape(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.setup.is_some() {
            return self.cancel_setup(w, cx);
        }
        if self.zoom.take().is_some() || self.confirm.take().is_some() {
            cx.notify();
            return;
        }
        if self.close_changelog() {
            cx.notify();
            return;
        }
        if matches!(self.popup, Popup::Context | Popup::Model | Popup::Effort) {
            self.picker_key("escape", w, cx);
            return;
        }
        if self.popup == Popup::Runnables {
            self.escape_runnables(w, cx);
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
        } else if self.dock && !self.prefs().dock_pinned {
            self.toggle_dock(w, cx)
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
        if matches!(self.popup, Popup::Projects | Popup::Chats) {
            self.shown_switch = self.popup;
        }
        if self.popup == Popup::Project {
            self.project_menu.shown.clone_from(&self.menu);
        }
        let viewport = w.viewport_size();
        let width = viewport.width.as_f32();
        // A panel is a drawer over the conversation until it is pinned; then
        // it takes room beside it, and so does a pinned terminal under it.
        let (pinned, dock_pinned) = (self.prefs().pinned, self.prefs().dock_pinned);
        // With a pinned panel open on a small window the sidebar folds to its rail.
        let full = !self.prefs().slim && (self.panel == Panel::Closed || !pinned || width > 1180.);
        let side = if full { RAIL } else { SLIM };
        self.edge = side + 2. * GAP;
        let total = width - side - 3. * GAP;
        if self.panel != Panel::Closed {
            self.panel_width = if self.panel.wide() || self.reading() {
                (total * 0.53).max(380.)
            } else {
                (total * 0.42).clamp(360., 490.)
            };
        }
        let open = self.panel != Panel::Closed;
        let beside = if open && pinned {
            self.panel_width + GAP
        } else {
            0.
        };
        let content = total - beside;
        if self.dock_height == 0. {
            self.dock_height = match self.prefs().terminal_height {
                saved if saved >= 120. => saved,
                _ => 250.,
            };
        }
        // Leave room for the file toolbar and several lines of code above a pinned terminal.
        let reserve = if dock_pinned && self.file_visible() {
            390.
        } else if dock_pinned && !self.readonly() {
            // A tall draft can push the last lines of output off screen.
            // Allow for the composer, two outer margins, three row gaps
            // and the terminal's top padding.
            (self.composer.height() + 6. * GAP).max(260.)
        } else {
            260.
        };
        let dock_height = self
            .dock_height
            .min(viewport.height.as_f32() - TOP - reserve)
            .max(120.);
        // The slideouts are clipped tracks: each card keeps its final size
        // and is revealed, so nothing inside reflows while it moves.
        let side_track = glide("rail", side, 420, w, cx);
        let panel_track = glide(
            "inspector",
            if open { self.panel_width + GAP } else { 0. },
            380,
            w,
            cx,
        );
        let dock_track = glide(
            "dock",
            if self.dock && self.project().is_some() {
                dock_height + GAP
            } else {
                0.
            },
            340,
            w,
            cx,
        );
        let sliding =
            (side_track - side).abs() > 0.5 || pinned && (panel_track - beside).abs() > 0.5;
        let banner = self
            .release
            .as_ref()
            .filter(|r| r.version != self.skipped && r.state != "failed")
            .cloned();
        let announcing = reveal("update-banner", banner.is_some(), 320, w, cx);
        if banner.is_some() {
            self.last_release.clone_from(&banner);
        }
        // The conversation is laid out at its final width from the first
        // frame of a slide. Re-wrapping every message on every frame is what
        // makes a slide stutter; being clipped for a moment does not show.
        let mut center = col().h_full().relative().gap(px(GAP));
        center = if sliding {
            center.w(px(content)).flex_shrink_0()
        } else {
            center.flex_1()
        };
        center = center.child(self.topbar(content, w, cx));
        if announcing > 0.001
            && let Some(release) = &self.last_release
        {
            center = center.child(unfold(
                "update-banner-fold",
                announcing,
                self.update_banner(release, cx),
            ));
        }
        if self.project().is_some() {
            let flight = self.send_motion(w, cx);
            center = center.child(self.conversation_or_file(content, w, cx));
            if !self.readonly() {
                center = center
                    .child(self.composer_view(content, w, cx))
                    .children(flight);
            }
            if dock_track > 0.5 && dock_pinned {
                center = center.child(
                    col()
                        .w_full()
                        .h(px(dock_track))
                        .flex_shrink_0()
                        .overflow_hidden()
                        .opacity((dock_track / dock_height).clamp(0., 1.))
                        .child(
                            div()
                                .w_full()
                                .h(px(dock_height + GAP))
                                .flex_shrink_0()
                                .child(self.terminal_dock(content, dock_height, w, cx)),
                        ),
                );
            } else if dock_track > 0.5 {
                // A drawer: it rises over the conversation and the message
                // box instead of squeezing them.
                center = center.child(
                    drawer()
                        .left_0()
                        .right_0()
                        .h(px(dock_height))
                        .bottom(px(dock_track - dock_height - GAP))
                        .opacity((dock_track / dock_height).clamp(0., 1.))
                        .on_mouse_down_out(cx.listener(|this, ev: &MouseDownEvent, w, cx| {
                            if this.dock && this.outside(ev) {
                                this.toggle_dock(w, cx)
                            }
                        }))
                        .child(self.terminal_dock(content, dock_height, w, cx)),
                );
            }
        } else {
            center = center.child(self.welcome(cx));
        }
        center = center.children(self.toast(w, cx));
        let switching = reveal(
            "menu-switch",
            matches!(self.popup, Popup::Projects | Popup::Chats),
            200,
            w,
            cx,
        );
        if switching > 0.001 {
            let (project, chat) = self.crumbs.get();
            let anchor = if self.shown_switch == Popup::Projects {
                project
            } else {
                chat
            };
            center = center.child(self.switcher(switching, anchor - side_track - 2. * GAP, cx));
        }
        // One glass card that grows from the rail into the full sidebar; the
        // two layouts cross-fade inside it at their own fixed widths.
        let spread = ((side_track - SLIM) / (RAIL - SLIM)).clamp(0., 1.);
        let mut side_card = pane()
            .w_full()
            .flex_1()
            .min_h_0()
            .relative()
            .rounded(px(28.))
            .overflow_hidden();
        if spread > 0.001 {
            side_card = side_card.child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left_0()
                    .opacity(spread)
                    .child(self.sidebar(w, cx)),
            );
        }
        if spread < 0.999 {
            side_card = side_card.child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left_0()
                    .opacity(1. - spread)
                    .child(self.slim_rail(cx)),
            );
        }
        // Folded, the card starts under the window buttons: three of them do
        // not fit inside a card this narrow without crowding it.
        let clear = if cfg!(target_os = "macos") {
            (1. - spread) * (TOP + GAP)
        } else {
            0.
        };
        let mut body = row()
            .size_full()
            .items_stretch()
            .p(px(GAP))
            .child(
                col()
                    .w(px(side_track))
                    .mr(px(GAP))
                    .flex_shrink_0()
                    .h_full()
                    .pt(px(clear))
                    .child(side_card),
            )
            .child(if sliding {
                div()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .overflow_hidden()
                    .child(center)
            } else {
                center
            });
        let mut slideover = None;
        if panel_track > 0.5 && !pinned {
            slideover = Some(
                drawer()
                    .top(px(TOP + 2. * GAP))
                    .bottom(px(GAP))
                    .w(px(self.panel_width))
                    .right(px(panel_track - self.panel_width))
                    .opacity((panel_track / self.panel_width.max(1.)).clamp(0., 1.))
                    .on_mouse_down_out(cx.listener(|this, ev: &MouseDownEvent, w, cx| {
                        if this.panel != Panel::Closed && this.outside(ev) {
                            this.open_panel(Panel::Closed, w, cx)
                        }
                    }))
                    .child(self.inspector(self.panel_width, w, cx)),
            );
        } else if panel_track > 0.5 {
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
            .on_action(cx.listener(|this, _: &ToggleRail, _, cx| this.toggle_slim(cx)))
            .on_action(cx.listener(|this, _: &SearchProjects, w, cx| {
                this.update_prefs(|prefs| prefs.slim = false, cx);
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
            .on_action(cx.listener(|this, _: &crate::WhatsNew, _, cx| this.show_changelog("", cx)))
            .on_action(cx.listener(|this, _: &Terminal, w, cx| {
                if this.project().is_some() {
                    this.toggle_dock(w, cx)
                }
            }))
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, w, cx| {
                let key = ev.keystroke.key.as_str();
                if key == "escape" {
                    if this.setup.is_none() && this.file_escape(w, cx) {
                        return;
                    }
                    this.escape(w, cx);
                    cx.stop_propagation()
                } else if this.popup == Popup::Mention {
                    this.mention_key(ev, w, cx)
                } else if matches!(this.popup, Popup::Projects | Popup::Chats)
                    && matches!(key, "up" | "down")
                {
                    let count = this.switch_rows(cx).len().max(1);
                    this.pick = (this.pick.min(count - 1)
                        + if key == "up" { count - 1 } else { 1 })
                        % count;
                    cx.stop_propagation();
                    cx.notify()
                }
            }))
            // The terminal's top edge is dragged to resize it.
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, w, cx| {
                if this.console.resizing {
                    let bottom = w.viewport_size().height - px(GAP);
                    this.dock_height = (bottom - ev.position.y).as_f32().clamp(120., 900.);
                    cx.notify()
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    if std::mem::take(&mut this.console.resizing) {
                        let height = this.dock_height;
                        this.update_prefs(|prefs| prefs.terminal_height = height, cx)
                    }
                }),
            )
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
            .children(slideover)
            .children(self.link_card(w, cx))
            .children(self.project_menu(w, cx))
            .children(self.changelog_card(side, w, cx))
            .children(self.overlay(w, cx))
            .children(self.caret_layer(w, cx))
    }
}

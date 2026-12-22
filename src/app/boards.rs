use super::{inspector::panel_scroll, *};

#[derive(Clone)]
struct DragCard {
    board: String,
    key: String,
    title: String,
}
impl Render for DragCard {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        glass()
            .w(px(224.))
            .p(px(12.))
            .child(label(short(&self.title, 100)))
    }
}
impl Torque {
    fn select_board(&mut self, key: String, w: &mut Window, cx: &mut Context<Self>) {
        let prompt = self
            .board
            .data
            .rules
            .iter()
            .find(|r| r.board == key)
            .map(|r| r.prompt.clone())
            .unwrap_or_default();
        self.fields
            .automation
            .update(cx, |s, cx| s.set_value(prompt, w, cx));
        self.board.selected = Some(key);
        self.board.moving = None;
        self.board.automating = false;
        cx.notify();
    }
    fn card_item(
        &self,
        board: Option<&Board>,
        card: &Card,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let key = card.id.clone();
        let moves = key.clone();
        let create = key.clone();
        let link = card.url.clone();
        let can_move = board.is_some_and(|b| !b.columns.is_empty()) && !self.readonly();
        let mut tools = row().gap(px(4.));
        if !self.readonly() {
            tools = tools.child(
                button(format!("card-{key}"), "Branch", "git-fork")
                    .h(px(26.))
                    .text_size(px(12.))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"card","id":create}), cx)
                    })),
            )
        }
        if can_move {
            tools = tools.child(
                icon_button(format!("move-{key}"), "Move card", "arrow-right-left").on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.board.moving = if this.board.moving.as_ref() == Some(&moves) {
                            None
                        } else {
                            Some(moves.clone())
                        };
                        cx.notify()
                    }),
                ),
            )
        }
        if link.starts_with("https://github.com/") {
            tools = tools.child(space()).child(
                icon_button(format!("open-{key}"), "Open in GitHub", "external-link")
                    .on_click(move |_, _, cx| cx.open_url(&link)),
            )
        }
        let name = if let Some(number) = card.number {
            format!("{} #{number}", card.repo)
        } else {
            "Draft".into()
        };
        let mut el = col()
            .id(SharedString::from(format!("board-item-{key}")))
            .w_full()
            .flex_shrink_0()
            .rounded(px(9.))
            .p(px(11.))
            .bg(rgba(0xffffff09))
            .gap(px(7.))
            .child(dim(short(&name, 28)).text_size(px(11.)))
            .child(label(short(&card.title, 255)).font_weight(FontWeight::MEDIUM))
            .child(tools);
        if let Some(board) = board
            && can_move
        {
            let drag = DragCard {
                board: board.id.clone(),
                key: key.clone(),
                title: card.title.clone(),
            };
            el = el.on_drag(drag, |drag, _, _, cx| cx.new(|_| drag.clone()));
            if self.board.moving.as_ref() == Some(&key) {
                for column in &board.columns {
                    let status = column.id.clone();
                    let board = board.id.clone();
                    let item = key.clone();
                    el = el.child(
                        option(
                            format!("to-{item}-{status}"),
                            column.name.clone(),
                            "arrow-right",
                            status == card.status,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.board.moving = None;
                            this.issue(
                                json!({"op":"moveCard","board":board,"id":item,"status":status}),
                                cx,
                            )
                        })),
                    );
                }
            }
        }
        el
    }
    pub(super) fn board_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        if self.project().is_none_or(|p| p.repo.is_none()) {
            return panel_scroll("board-help").child(dim("Choose a GitHub repository in Projects to view its boards. Link your local checkout from Source control."))
                .child(button("board-login","Account settings","github").on_click(cx.listener(|this,_,w,cx|{this.account.tab=0;this.open_panel(Panel::Settings,w,cx)}))).into_any_element();
        }
        let selected = self.board.selected.as_deref().unwrap_or_default();
        let board = self.board.data.boards.iter().find(|b| b.id == selected);
        let mut panel = col().flex_1().gap(px(10.)).p(px(14.));
        let mut choices = row()
            .id("boards")
            .flex_shrink_0()
            .gap(px(6.))
            .overflow_x_scroll();
        for item in &self.board.data.boards {
            let key = item.id.clone();
            choices = choices.child(
                control(format!("board-{key}"), item.title.clone())
                    .px(px(11.))
                    .rounded_full()
                    .when(key == selected, |el| picked(el).text_color(rgb(ACCENT)))
                    .child(short(&format!("#{} {}", item.number, item.title), 30))
                    .on_click(
                        cx.listener(move |this, _, w, cx| this.select_board(key.clone(), w, cx)),
                    ),
            );
        }
        choices = choices.child(
            control("issues", "Open issues and pull requests")
                .px(px(11.))
                .rounded_full()
                .when(selected.is_empty(), |e| picked(e).text_color(rgb(ACCENT)))
                .child("Issues & PRs")
                .on_click(cx.listener(|this, _, w, cx| this.select_board(String::new(), w, cx))),
        );
        panel = panel.child(choices);
        let rule = self.board.data.rules.iter().find(|r| r.board == selected);
        let mut toolbar = row().gap(px(6.)).child(
            div()
                .flex_1()
                .child(self.fields.input("cards").cleanable(true)),
        );
        if let Some(b) = board
            && b.url.starts_with("https://github.com/")
        {
            let url = b.url.clone();
            toolbar = toolbar.child(
                icon_button("open-board", "Open board in GitHub", "external-link")
                    .on_click(move |_, _, cx| cx.open_url(&url)),
            );
        }
        if !self.readonly() {
            toolbar = toolbar.child(
                button(
                    "automation",
                    if rule.is_some() {
                        "Rule on"
                    } else {
                        "Automate"
                    },
                    "workflow",
                )
                .on_click(cx.listener(|this, _, w, cx| {
                    this.board.automating = !this.board.automating;
                    if this.board.automating {
                        let prompt = this
                            .board
                            .data
                            .rules
                            .iter()
                            .find(|r| Some(&r.board) == this.board.selected.as_ref())
                            .map(|r| r.prompt.clone())
                            .unwrap_or_default();
                        this.fields
                            .automation
                            .update(cx, |s, cx| s.set_value(prompt, w, cx));
                    }
                    cx.notify()
                })),
            )
        }
        panel = panel.child(toolbar);
        if self.board.automating {
            let key = selected.to_owned();
            let off = key.clone();
            let provider = rule
                .map(|r| r.provider.as_str())
                .unwrap_or(&self.composer.provider);
            let model = rule
                .map(|r| r.model.as_str())
                .unwrap_or(&self.composer.model);
            panel=panel.child(col().gap(px(8.)).flex_shrink_0().child(heading("When a new card appears"))
                .child(dim(format!("Create a worktree and start {} · {} here. Runs while Torque is open. Card text is treated as untrusted context.",provider_label(provider),model)))
                .child(Textarea::new(&self.fields.automation).aria_label("Automation prompt"))
                .child(row().gap(px(7.)).child(primary("enable-rule","Save rule","check").on_click(cx.listener(move|this,_,_,cx|{
                    let prompt=this.fields.automation.read(cx).value().to_string();if prompt.trim().is_empty(){this.notify("Enter an automation prompt.",true,cx);return}
                    this.prompt("Start automatic agent runs?",format!("New cards will start {} in new worktrees on {}, even after you quit the UI. This may use model credits.",provider_label(&this.composer.provider),this.workspace.hardware.name),"Enable",json!({"op":"workflow","board":key,"provider":this.composer.provider,"model":this.composer.model,"prompt":prompt}),cx)
                }))).when(rule.is_some(),|e|e.child(button("disable-rule","Disable","").on_click(cx.listener(move|this,_,_,cx|{
                    this.board.automating=false;this.issue(json!({"op":"workflow","board":off,"provider":this.composer.provider,"prompt":""}),cx)
                }))))));
        }
        if self.busy("boards") {
            panel = panel.child(dim("Reading GitHub Projects…"))
        }
        if !self.board.data.warning.is_empty() {
            panel = panel.child(dim(self.board.data.warning.clone()).text_color(rgb(AMBER)))
        }
        let query = self.fields.get("cards", cx).to_lowercase();
        let matches = |card: &&Card| {
            query.is_empty()
                || card.title.to_lowercase().contains(&query)
                || card
                    .number
                    .is_some_and(|n| format!("#{n}").contains(&query))
        };
        if let Some(b) = board
            && !b.columns.is_empty()
        {
            let mut columns = row()
                .id("board-columns")
                .overflow_x_scroll()
                .restrict_scroll_to_axis()
                .items_stretch()
                .flex_1()
                .gap(px(9.));
            let extra = Column {
                id: String::new(),
                name: "No status".into(),
            };
            for column in b.columns.iter().chain(std::iter::once(&extra)) {
                let status = column.id.clone();
                let board_id = b.id.clone();
                let cards = b
                    .cards
                    .iter()
                    .filter(|c| c.status == status)
                    .filter(matches)
                    .collect::<Vec<_>>();
                if cards.is_empty() && status.is_empty() {
                    continue;
                }
                let mut lane = col()
                    .id(SharedString::from(format!("lane-{status}")))
                    .w(px(221.))
                    .h_full()
                    .flex_shrink_0()
                    .overflow_y_scroll()
                    .restrict_scroll_to_axis()
                    .bg(rgba(WELL))
                    .border_1()
                    .border_color(rgba(LINE))
                    .rounded(px(16.))
                    .p(px(8.))
                    .gap(px(8.))
                    .child(
                        row()
                            .px(px(4.))
                            .py(px(5.))
                            .gap(px(8.))
                            .child(label(column.name.clone()).truncate().flex_1())
                            .child(dim(cards.len().to_string())),
                    );
                if !status.is_empty() {
                    lane=lane.drag_over::<DragCard>(|s,_,_,_|s.bg(rgba(SELECT))).on_drop(cx.listener(move|this,drag:&DragCard,_,cx|{
                    if drag.board==board_id{this.issue(json!({"op":"moveCard","board":drag.board,"id":drag.key,"status":status}),cx)}
                }));
                }
                for card in cards {
                    lane = lane.child(self.card_item(Some(b), card, cx))
                }
                columns = columns.child(lane);
            }
            panel = panel.child(columns);
        } else {
            let mut list = col()
                .id("card-list")
                .overflow_y_scroll()
                .flex_1()
                .gap(px(8.));
            let cards = board.map(|b| &b.cards).unwrap_or(&self.board.data.issues);
            if cards.is_empty() && self.board.loaded {
                list = list.child(dim(
                    "No open items. New cards will appear here after refresh.",
                ))
            }
            for card in cards.iter().filter(matches) {
                list = list.child(self.card_item(board, card, cx));
            }
            panel = panel.child(list);
        }
        panel.into_any_element()
    }
}

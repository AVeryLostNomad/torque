use super::{inspector::panel_scroll, *};

impl Torque {
    pub(super) fn agent_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut panel = panel_scroll("agent-activity");
        let threads = &self.workspace.threads;
        if !threads.iter().any(|t| t.agent.is_some()) {
            return panel
                .child(heading("No agent activity yet"))
                .child(dim("Start a conversation to see its progress here. You can keep working in other conversations while an agent runs."))
                .into_any_element();
        }
        panel = panel.child(dim(
            "Latest turn in each conversation, across this project’s devices.",
        ));
        for (live, group) in [(true, "In progress"), (false, "Recent")] {
            let mut first = true;
            for thread in threads {
                let Some(agent) = &thread.agent else { continue };
                if thread.running() != live {
                    continue;
                }
                if first {
                    panel = panel.child(section(group));
                    first = false;
                }
                panel = panel.child(self.agent_card(thread, agent, cx));
            }
        }
        panel.into_any_element()
    }

    fn agent_card(&self, thread: &Thread, agent: &AgentSummary, cx: &mut Context<Self>) -> Div {
        let (status, color) = match agent.state.as_str() {
            "running" => ("Running", MINT),
            "failed" => ("Failed", RED),
            "cancelled" => ("Stopped", AMBER),
            _ => ("Finished", MUTED),
        };
        let current = thread.id == self.workspace.thread;
        let control = agent.mine && !self.readonly() && thread.running();
        let mut card = inset()
            .flex_shrink_0()
            .when(current, |e| {
                e.border_color(rgba(0xb6a7ff77)).bg(rgba(SELECT))
            })
            .child(
                row()
                    .gap(px(7.))
                    .child(dot(color))
                    .child(dim(status).text_color(rgb(color)))
                    .child(space())
                    .child(dim(format_time(agent.at, true))),
            )
            .child(heading(agent.prompt.as_ref().unwrap_or(&thread.title).clone()).truncate());
        if agent.prompt.is_some() {
            card = card.child(dim(format!("In {}", thread.title)).truncate());
        }
        let provider = provider_label(&agent.provider);
        let model = if agent.model == "default" {
            provider.to_owned()
        } else {
            format!("{provider} · {}", agent.model)
        };
        card = card
            .child(
                row()
                    .gap(px(7.))
                    .text_color(rgb(MUTED))
                    .child(glyph(provider_icon(&agent.provider), 14.))
                    .child(label(model).truncate().flex_1()),
            )
            .child(
                row()
                    .gap(px(7.))
                    .text_color(rgb(MUTED))
                    .child(glyph("monitor", 14.))
                    .child(dim(agent.device.clone()).truncate().flex_1()),
            );
        if let Some(usage) = &agent.usage {
            card = card.child(
                row()
                    .gap(px(7.))
                    .text_color(rgb(FAINT))
                    .child(glyph("chart-no-axes-column", 14.))
                    .child(dim(usage.clone()).flex_1()),
            );
        }
        let mut actions = row().mt(px(3.)).gap(px(6.));
        if let Some(origin) = thread.origin.clone() {
            actions = actions.child(
                icon_button(
                    format!("agent-origin-{}", thread.id),
                    "Open parent conversation",
                    "git-fork",
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.issue(json!({"op":"thread", "id":origin}), cx)
                })),
            );
        }
        if current {
            actions = actions.child(dim("Current").text_color(rgb(ACCENT)));
        }
        actions = actions.child(space());
        if control {
            let head = thread.head.clone();
            actions = actions.child(
                button(format!("agent-stop-{}", thread.id), "Stop", "square")
                    .text_color(rgb(RED))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue(json!({"op":"cancel", "id":head}), cx)
                    })),
            );
        }
        let title = if control && agent.provider == "omp" {
            "Guide"
        } else {
            "Open"
        };
        let id = thread.id.clone();
        card.child(actions.child(
            button(format!("agent-open-{id}"), title, "arrow-right").on_click(cx.listener(
                move |this, _, w, cx| {
                    if this.workspace.thread != id {
                        this.issue(json!({"op":"thread", "id":id}), cx);
                    }
                    this.open_panel(Panel::Closed, w, cx);
                },
            )),
        ))
    }
}

//! Things in a conversation that can be acted on in place: Torque Script an
//! agent offered to run, and the questions and approvals a turn is waiting on.
use super::*;
use syntax::Code;

/// A stretch of a message: prose, or a fenced Torque Script block.
#[derive(Debug, PartialEq)]
pub(super) enum Segment<'a> {
    Prose(&'a str),
    /// `closed` is false while the fence is still being written.
    Script {
        source: &'a str,
        closed: bool,
    },
}

/// The backticks a line opens a fence with, and the language it names.
fn fence(line: &str) -> Option<(usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    let rest = &line[indent..];
    let ticks = rest.len() - rest.trim_start_matches('`').len();
    (indent <= 3 && ticks >= 3).then(|| (ticks, rest[ticks..].trim()))
}
fn runnable(info: &str) -> bool {
    let language = info.split_whitespace().next().unwrap_or_default();
    ["torque-script", "trs", "torque"]
        .iter()
        .any(|name| language.eq_ignore_ascii_case(name))
}

/// Splits Markdown at its Torque Script fences. Other fences stay inside the
/// prose around them, so a script quoted in another code block is not run.
pub(super) fn segments(text: &str) -> Vec<Segment<'_>> {
    let mut found = Vec::new();
    let mut prose = 0;
    // The fence we are inside: its width, and where a script's body starts.
    let mut open: Option<(usize, Option<usize>)> = None;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let marker = fence(line.trim_end_matches(['\n', '\r']));
        match (open, marker) {
            (None, Some((ticks, info))) => {
                let script = runnable(info);
                if script && !text[prose..start].trim().is_empty() {
                    found.push(Segment::Prose(&text[prose..start]));
                }
                open = Some((ticks, script.then_some(at)));
            }
            (Some((width, body)), Some((ticks, ""))) if ticks >= width => {
                if let Some(body) = body {
                    found.push(Segment::Script {
                        source: text[body..start].trim_end_matches(['\n', '\r']),
                        closed: true,
                    });
                    prose = at;
                }
                open = None;
            }
            _ => {}
        }
    }
    match open {
        Some((_, Some(body))) => found.push(Segment::Script {
            source: text[body..].trim_end_matches(['\n', '\r']),
            closed: false,
        }),
        _ if !text[prose..].trim().is_empty() => found.push(Segment::Prose(&text[prose..])),
        _ => {}
    }
    found
}

impl Torque {
    /// An Executable Block: Torque Script with a play button, and a choice of
    /// device to its left. Its output stays under it.
    pub(super) fn exec_block(
        &self,
        key: String,
        source: &str,
        ready: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let block = self.blocks.get(&key);
        let roots = &self.workspace.roots;
        let device = block.map(|b| b.device.clone()).unwrap_or_default();
        let job = block
            .filter(|b| !b.job.is_empty())
            .and_then(|b| self.console.jobs.iter().find(|j| j.id == b.job));
        let running = job.is_some_and(|j| j.exit.is_none());
        let choosing = self.popup == Popup::Runner && self.menu == key;
        let (pick, run, copy) = (key.clone(), key.clone(), source.to_owned());
        let script = source.to_owned();
        let target = device.clone();
        let action = if running {
            let id = job.map(|j| j.id.clone()).unwrap_or_default();
            send_button(format!("stop-{key}"), "Stop", "square", SendState::Stop).on_click(
                cx.listener(move |this, _, _, cx| this.issue(json!({"op":"stopJob","id":id}), cx)),
            )
        } else if ready && !self.readonly() {
            send_button(format!("run-{key}"), "Run", "play", SendState::Ready).on_click(
                cx.listener(move |this, _, _, cx| {
                    this.blocks.entry(run.clone()).or_default().job.clear();
                    this.run_script(script.clone(), target.clone(), run.clone(), cx)
                }),
            )
        } else {
            send_button(format!("run-{key}"), "Run", "play", SendState::Off)
        };
        let head = row()
            .h(px(42.))
            .pl(px(7.))
            .pr(px(7.))
            .gap(px(8.))
            .child(
                control(format!("runs-on-{key}"), "Choose where this runs")
                    .h(px(28.))
                    .pl(px(9.))
                    .pr(px(8.))
                    .gap(px(6.))
                    .rounded_full()
                    .bg(rgba(TINT))
                    .text_size(px(12.))
                    .text_color(rgb(MUTED))
                    .aria_expanded(choosing)
                    .when(choosing, picked)
                    .child(glyph("monitor", 13.))
                    .child("Runs on")
                    .child(
                        div()
                            .text_color(rgb(FG))
                            .font_weight(FontWeight::MEDIUM)
                            .child(short(&self.runner_name(&device), 18)),
                    )
                    .child(glyph("chevron-down", 11.).text_color(rgb(FAINT)))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        this.toggle_menu(Popup::Runner, pick.clone(), w, cx)
                    })),
            )
            .child(space())
            .child(eyebrow("Torque Script"))
            .child(
                icon_button(format!("copy-block-{key}"), "Copy script", "copy")
                    .size(px(28.))
                    .on_click(move |_, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(copy.clone()))
                    }),
            )
            .child(action.size(px(30.)));
        let mut card = col()
            .w_full()
            .rounded(px(14.))
            .border_1()
            .border_color(rgba((ACCENT << 8) | if running { 0x73 } else { 0x33 }))
            .bg(rgba(0x00000059))
            .child(head);
        let menu = reveal(
            SharedString::from(format!("runner-{key}")),
            choosing,
            220,
            w,
            cx,
        );
        if menu > 0.001 {
            card = card.child(unfold(
                SharedString::from(format!("runner-fold-{key}")),
                menu,
                col().px(px(6.)).pb(px(6.)).child(self.runner_menu(
                    &key,
                    &device,
                    Some(source),
                    cx,
                )),
            ));
        }
        card = card.child(rule()).child(
            div()
                .w_full()
                .px(px(14.))
                .py(px(10.))
                .font_family(MONO)
                .text_size(px(12.5))
                .line_height(px(19.))
                .text_color(rgb(FG))
                .child({
                    let id = format!("block-code-{key}");
                    let code = Code::shell(source, roots);
                    if ready {
                        self.linked_code(id, code, false, cx)
                    } else {
                        code.element(id)
                    }
                }),
        );
        let Some(job) = job else {
            return card;
        };
        let (tone, state) = match job.exit {
            None => (ACCENT, "Running".to_owned()),
            Some(0) => (MINT, "Finished".to_owned()),
            Some(code) => (RED, format!("Exit {code}")),
        };
        let output = job.text.trim_end();
        let tail = &output[output.ceil_char_boundary(output.len().saturating_sub(16_000))..];
        let enter = appear(SharedString::from(format!("output-{key}")), 240, w, cx);
        card.child(rule()).child(rise(
            col()
                .w_full()
                .child(
                    row()
                        .h(px(30.))
                        .px(px(14.))
                        .gap(px(7.))
                        .child(if job.exit.is_none() {
                            pulse(
                                SharedString::from(format!("block-live-{key}")),
                                row().child(dot(tone)),
                            )
                            .into_any_element()
                        } else {
                            dot(tone).into_any_element()
                        })
                        .child(dim(state).text_color(rgb(tone)))
                        .child(
                            dim(format!("on {}", self.runner_name(&job.device)))
                                .text_color(rgb(FAINT)),
                        ),
                )
                .when(!tail.is_empty(), |el| {
                    el.child(
                        nested_scroll(col(), format!("block-out-{key}"), w, cx)
                            .max_h(px(280.))
                            .px(px(14.))
                            .pb(px(10.))
                            .child(
                                div()
                                    .w_full()
                                    .flex_shrink_0()
                                    .font_family(MONO)
                                    .text_size(px(12.))
                                    .line_height(px(18.))
                                    .text_color(rgb(TEXT))
                                    .child(self.job_output(
                                        format!("block-text-{}", job.id),
                                        job,
                                        tail,
                                        cx,
                                    )),
                            ),
                    )
                }),
            enter,
            4.,
        ))
    }
    /// A turn that stopped to ask: the question or approval sits in the
    /// conversation, last, where the answer will go.
    pub(super) fn request_card(
        &self,
        request: &Approval,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let (id, deny) = (request.id.clone(), request.id.clone());
        let queued = self.approvals.len().saturating_sub(1);
        let enter = appear(SharedString::from(format!("request-{id}")), 320, w, cx);
        let tone = if request.flagged { RED } else { ACCENT };
        let mut card = col()
            .flex_1()
            .min_w_0()
            .gap(px(10.))
            .p(px(14.))
            .rounded(px(18.))
            .border_1()
            .border_color(rgba((tone << 8) | 0x59))
            .bg(linear_gradient(
                160.,
                linear_color_stop(
                    rgba(if request.flagged {
                        0x2e1c22e6
                    } else {
                        0x2a2a22e6
                    }),
                    0.,
                ),
                linear_color_stop(rgba(0x16171ee6), 0.5),
            ))
            .shadow(vec![halo(tone, 0.18)])
            .child(
                row()
                    .gap(px(8.))
                    .when(request.flagged, |el| {
                        el.child(glyph("shield-alert", 16.).text_color(rgb(RED)))
                            .child(label("Stopped by auto mode").text_color(rgb(RED)))
                    })
                    .child(heading(request.title.clone()).text_size(px(15.)).flex_1())
                    .when(queued > 0, |el| el.child(kbd(format!("+{queued} waiting")))),
            );
        if let Some(options) = &request.options {
            if !request.detail.trim().is_empty() {
                card = card.child(rich(format!("request-text-{id}"), &request.detail, false));
            }
            let mut choices = col().gap(px(4.));
            for (index, answer) in options.iter().enumerate() {
                let (answer, key) = (answer.clone(), id.clone());
                choices = choices.child(
                    control(format!("answer-{index}"), answer.clone())
                        .w_full()
                        .min_h(px(38.))
                        .h_auto()
                        .py(px(8.))
                        .px(px(10.))
                        .gap(px(10.))
                        .rounded(px(12.))
                        .bg(rgba(TINT))
                        .border_color(rgba(LINE))
                        .child(kbd((index + 1).to_string()))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(13.5))
                                .line_height(px(20.))
                                .text_color(rgb(FG))
                                .child(answer.clone()),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.issue(json!({"op":"approve","id":key,"answer":answer}), cx)
                        })),
                );
            }
            let reply = id.clone();
            card = card.child(choices).child(
                row()
                    .gap(px(6.))
                    .child(div().flex_1().child(self.fields.input("answer")))
                    .child(button("skip", "Skip", "").on_click(cx.listener(
                        move |this, _, _, cx| {
                            this.issue(json!({"op":"approve","id":deny,"allow":false}), cx)
                        },
                    )))
                    .child(primary("reply", "Answer", "arrow-up").on_click(cx.listener(
                        move |this, _, _, cx| {
                            let answer = this.fields.get("answer", cx);
                            if !answer.trim().is_empty() {
                                this.issue(json!({"op":"approve","id":reply,"answer":answer}), cx)
                            }
                        },
                    ))),
            );
        } else {
            let flagged = request.flagged;
            if flagged {
                for (caption, text) in [
                    ("Why it was stopped", &request.reason),
                    ("What the agent says it is doing", &request.intent),
                ] {
                    if !text.trim().is_empty() {
                        card = card.child(
                            col().gap(px(3.)).child(label(caption)).child(
                                div()
                                    .text_size(px(13.5))
                                    .line_height(px(20.))
                                    .text_color(rgb(FG))
                                    .child(SharedString::from(text.clone())),
                            ),
                        );
                    }
                }
            }
            let auto = self.workspace.approvals != "ask";
            let once_only = request.once_only;
            let note = if once_only {
                "The tool didn’t identify the target, so this permission can’t be saved.".to_owned()
            } else if let Some(scope) = &request.always_scope {
                format!(
                    "Approve Always covers {scope} in this project, across chats and models on these devices."
                )
            } else {
                "Approve Always remembers this action and its arguments for this model and checkout on these devices.".to_owned()
            };
            let always = id.clone();
            card = card
                .child(
                    nested_scroll(inset(), format!("request-detail-{id}"), w, cx)
                        .max_h(px(240.))
                        .child(
                            details::approval(
                                &id,
                                &request.title,
                                &request.detail,
                                &self.workspace.roots,
                            )
                            .flex_shrink_0(),
                        ),
                )
                .when(!flagged, |el| {
                    el.child(
                        col()
                            .gap(px(4.))
                            .when(auto, |el| {
                                el.child(dim("Auto mode could not check this one."))
                            })
                            .child(dim(note)),
                    )
                })
                .child(
                    row()
                        .flex_wrap()
                        .justify_end()
                        .gap(px(8.))
                        .when(!flagged && !auto, |el| {
                            el.child(
                                ghost("approvals-on", "Turn on auto mode", "shield-check")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.issue(json!({"op":"approvals","mode":"auto"}), cx)
                                    })),
                            )
                        })
                        .child(button("deny", "Deny", "x").on_click(cx.listener(
                            move |this, _, _, cx| {
                                this.issue(json!({"op":"approve","id":deny,"allow":false}), cx)
                            },
                        )))
                        .when(!flagged, |el| {
                            el.child(
                                button("allow-always", "Approve Always", "check")
                                    .when(once_only, |el| el.still().opacity(0.45))
                                    .when(!once_only, |el| {
                                        el.on_click(cx.listener(move |this, _, _, cx| {
                                            let cmd = json!({"op":"approve","id":always,"allow":true,"always":true});
                                            this.issue(cmd, cx)
                                        }))
                                    }),
                            )
                        })
                        .child(
                            if flagged {
                                button("allow", "Run anyway", "triangle-alert")
                                    .text_color(rgb(RED))
                                    .border_color(rgba((RED << 8) | 0x66))
                            } else {
                                primary("allow", "Allow once", "check")
                            }
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    this.issue(json!({"op":"approve","id":id,"allow":true}), cx)
                                },
                            )),
                        ),
                );
        }
        rise(row(), enter, 10.)
            .w_full()
            .flex_shrink_0()
            .items_start()
            .gap(px(14.))
            .px(px(12.))
            .py(px(7.))
            .child(tile(36., ACCENT).child(glyph("circle-question-mark", 18.)))
            .child(card)
    }
}

#[cfg(test)]
mod tests {
    use super::{Segment::*, segments};

    #[test]
    fn splits_messages_at_torque_script_fences_only() {
        let text = "Run this:\n```torque-script\nnpm test\n```\nThen:\n```bash\nls\n```\n";
        assert_eq!(
            segments(text),
            vec![
                Prose("Run this:\n"),
                Script {
                    source: "npm test",
                    closed: true
                },
                Prose("Then:\n```bash\nls\n```\n"),
            ]
        );
    }
    #[test]
    fn a_script_inside_another_fence_is_prose() {
        let text = "````md\n```trs\nrm -rf x\n```\n````";
        assert_eq!(segments(text), vec![Prose(text)]);
    }
    #[test]
    fn an_unfinished_fence_is_a_block_that_cannot_run_yet() {
        assert_eq!(
            segments("```trs\necho hi\necho"),
            vec![Script {
                source: "echo hi\necho",
                closed: false
            }]
        );
    }
}

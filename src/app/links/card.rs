use super::*;

#[derive(Default)]
pub(super) struct Hover {
    target: Option<Target>,
    anchor: Point<Pixels>,
    over_link: bool,
    over_card: bool,
    open: bool,
    shown: bool,
    delay: Option<Task<()>>,
    request: u64,
    photo: Option<Photo>,
}

impl Torque {
    pub(super) fn follow(&mut self, target: Target, w: &mut Window, cx: &mut Context<Self>) {
        self.links.hover = Hover::default();
        if target.kind == LinkKind::Dir {
            self.reveal_folder(target.path.to_string(), w, cx);
        } else {
            self.open_file_at(target.path.to_string(), target.line, w, cx);
        }
    }

    pub(super) fn hover_link(
        &mut self,
        old: Option<Target>,
        new: Option<Target>,
        at: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        let hover = &mut self.links.hover;
        let Some(target) = new else {
            if hover.target == old {
                hover.over_link = false;
                self.leave_card(cx);
            }
            return;
        };
        if hover.target.as_ref() == Some(&target) && hover.open {
            hover.over_link = true;
            hover.delay = None;
            return;
        }
        *hover = Hover {
            target: Some(target),
            anchor: at,
            over_link: true,
            ..Hover::default()
        };
        hover.delay = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(280)).await;
            let _ = this.update(cx, |this, cx| {
                let hover = &mut this.links.hover;
                let Some(target) = &hover.target else { return };
                if target.kind == LinkKind::Image {
                    hover.request = this.sequence + 1;
                    let query = json!({"op":"thumbnail", "request":hover.request, "cwd":this.workspace.cwd, "path":target.path.as_str()});
                    this.issue(query, cx);
                } else {
                    hover.open = true;
                    hover.shown = true;
                    cx.notify();
                }
            });
        }));
    }

    fn leave_card(&mut self, cx: &mut Context<Self>) {
        let hover = &mut self.links.hover;
        if hover.over_link || hover.over_card {
            return;
        }
        hover.delay = None;
        if !hover.open {
            hover.target = None;
            return;
        }
        // Bridge the small gap between the word and the popover.
        hover.delay = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(150))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.links.hover.open = false;
                cx.notify();
            });
        }));
    }

    pub(in crate::app) fn link_thumbnail(&mut self, request: u64, image: Option<Photo>) {
        let hover = &mut self.links.hover;
        if request == hover.request && hover.over_link {
            hover.photo = image;
            hover.open = true;
            hover.shown = true;
        }
    }

    pub(in crate::app) fn link_card(
        &self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let hover = &self.links.hover;
        let t = reveal("file-link-card", hover.open, 160, w, cx);
        let target = hover.target.clone()?;
        let owner = cx.weak_entity();
        let dismiss = canvas(
            |_, _, _| (),
            move |_, _, w, _| {
                w.on_mouse_event(move |_: &ScrollEvent, phase, _, cx| {
                    if phase.capture() {
                        let _ = owner.update(cx, |this, cx| {
                            this.links.hover = Hover::default();
                            cx.notify();
                        });
                    }
                });
            },
        )
        .absolute()
        .inset_0();
        if !hover.shown || t <= 0.001 {
            return Some(dismiss.into_any_element());
        }
        let viewport = w.viewport_size();
        let width = (viewport.width.as_f32() - 20.).clamp(0., 268.);
        let height = if hover.photo.is_some() { 222. } else { 60. };
        let x = (hover.anchor.x.as_f32() - 32.)
            .clamp(10., (viewport.width.as_f32() - width - 10.).max(10.));
        let y = hover.anchor.y.as_f32();
        let above = y + height + 30. > viewport.height.as_f32();
        let top = if above { y - height - 16. } else { y + 16. };
        let instruction = if hover.photo.is_some() {
            "Click for full size"
        } else {
            "Click to open"
        };
        let card = glass()
            .id("file-link-card")
            .role(Role::Button)
            .aria_label(instruction)
            .absolute()
            .left(px(x))
            .top(px(top.max(8.) + (1. - t) * 5.))
            .w(px(width))
            .h(px(height))
            .rounded(px(15.))
            .p(px(8.))
            .gap(px(4.))
            .opacity(t)
            .when(hover.open, |el| el.occlude().cursor_pointer())
            .child(dismiss)
            .when_some(hover.photo.as_ref(), |el, photo| {
                let scale =
                    ((width - 18.).max(0.) / photo.width as f32).min(158. / photo.height as f32);
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .flex_shrink_0()
                        .w_full()
                        .h(px(158.))
                        .rounded(px(9.))
                        .overflow_hidden()
                        .bg(rgba(WELL))
                        .child(
                            img(photo.source.clone())
                                .w(px(photo.width as f32 * scale))
                                .h(px(photo.height as f32 * scale))
                                .object_fit(ObjectFit::Contain),
                        ),
                )
            })
            .child(
                row()
                    .h(px(19.))
                    .gap(px(6.))
                    .px(px(4.))
                    .child(glyph("link", 12.).text_color(rgb(CYAN)))
                    .child(
                        div()
                            .flex_1()
                            .truncate()
                            .font_family(MONO)
                            .text_size(px(12.))
                            .child(match target.line {
                                Some(line) => format!("{}:{line}", target.path).into(),
                                None => target.path.clone(),
                            }),
                    ),
            )
            .child(dim(instruction).px(px(4.)).line_height(px(17.)))
            .on_hover(cx.listener(|this, over: &bool, _, cx| {
                this.links.hover.over_card = *over;
                if *over {
                    this.links.hover.delay = None;
                } else {
                    this.leave_card(cx);
                }
            }))
            .when(hover.open, |el| {
                el.on_click(cx.listener(move |this, _, w, cx| this.follow(target.clone(), w, cx)))
            })
            .test_support();
        Some(card.into_any_element())
    }
}

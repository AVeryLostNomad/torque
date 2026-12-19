use super::{inspector::panel_scroll, *};

fn position(bounds: Bounds<Pixels>, p: Point<Pixels>) -> (f32, f32) {
    (
        ((p.x - bounds.origin.x) / bounds.size.width).clamp(0., 1.),
        ((p.y - bounds.origin.y) / bounds.size.height).clamp(0., 1.),
    )
}
impl Torque {
    pub(super) fn preview_url(&mut self, cx: &mut Context<Self>) {
        let url = self.fields.get("url", cx);
        let path = url.trim();
        if path.is_empty() {
            self.notify("Enter a local URL such as http://localhost:3000.", true, cx);
            return;
        }
        let value = if path.contains("://") {
            path.to_owned()
        } else {
            format!("http://{path}")
        };
        self.preview.mode = "click";
        self.preview.detail.clear();
        self.issue(
            json!({"op":"preview","target":{"kind":"web","value":value}}),
            cx,
        );
    }
    fn interact(&mut self, action: Value, cx: &mut Context<Self>) {
        self.issue(json!({"op":"interact","action":action}), cx)
    }
    pub(super) fn preview_type(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let text = self.fields.get("type", cx);
        if !text.is_empty() {
            self.interact(json!({"kind":"type","text":text}), cx);
            self.fields.set("type", "", w, cx)
        } else {
            self.interact(json!({"kind":"key","text":"Enter"}), cx)
        }
    }
    fn finish_region(&mut self, p: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some((start, _)) = self.preview.region.take() {
            let bounds = self.preview.bounds.get();
            let (a, b) = position(bounds, start);
            let (u, v) = position(bounds, p);
            let (width, height) = ((u - a).abs(), (v - b).abs());
            if width > 0.002 && height > 0.002 {
                self.interact(
                    json!({"kind":"crop","x":a.min(u),"y":b.min(v),"width":width,"height":height}),
                    cx,
                );
                self.preview.mode = "click";
            }
            cx.notify();
        }
    }
    fn preview_canvas(
        &self,
        photo: &Photo,
        available: f32,
        height: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let scale = (available / photo.width as f32).min(height / photo.height as f32);
        let (width, height) = (
            px(scale * photo.width as f32),
            px(scale * photo.height as f32),
        );
        let cell = self.preview.bounds.clone();
        let mut canvas = div()
            .id("live-canvas")
            .relative()
            .w(width)
            .h(height)
            .flex_shrink_0()
            .overflow_hidden()
            .child(
                img(photo.source.clone())
                    .size_full()
                    .object_fit(ObjectFit::Fill),
            );
        if !self.readonly() {
            canvas=canvas.cursor(if matches!(self.preview.mode,"crop"|"inspect"){CursorStyle::Crosshair}else{CursorStyle::PointingHand})
                .on_mouse_down(MouseButton::Left,cx.listener(|this,e:&MouseDownEvent,_,cx|{
                    let (x,y)=position(this.preview.bounds.get(),e.position);
                    if this.preview.mode=="crop"{this.preview.region=Some((e.position,e.position));cx.notify()}
                    else{this.interact(json!({"kind":if this.preview.mode=="inspect"{"inspect"}else{"click"},"x":x,"y":y}),cx)}
                }))
                .on_mouse_move(cx.listener(|this,e:&MouseMoveEvent,_,cx|{
                    if let Some((_,end))=&mut this.preview.region{*end=e.position;cx.notify()}
                }))
                .on_mouse_up(MouseButton::Left,cx.listener(|this,e:&MouseUpEvent,_,cx|this.finish_region(e.position,cx)))
                .on_mouse_up_out(MouseButton::Left,cx.listener(|this,e:&MouseUpEvent,_,cx|this.finish_region(e.position,cx)))
                .on_scroll(cx.listener(|this,e:&ScrollEvent,_,cx|{
                    if this.preview.mode!="crop"{
                        let (x,y)=position(this.preview.bounds.get(),e.position);
                        let dy=-e.delta.pixel_delta(px(19.)).y.as_f32();
                        this.interact(json!({"kind":"scroll","x":x,"y":y,"dy":dy}),cx);cx.stop_propagation();
                    }
                }));
            if let Some((a, b)) = self.preview.region {
                let origin = cell.get().origin;
                canvas = canvas.child(
                    div()
                        .absolute()
                        .left(a.x.min(b.x) - origin.x)
                        .top(a.y.min(b.y) - origin.y)
                        .w((a.x - b.x).abs())
                        .h((a.y - b.y).abs())
                        .border_1()
                        .border_color(rgb(ACCENT))
                        .bg(rgba(0xb69aff31)),
                );
            }
        }
        row()
            .flex_shrink_0()
            .w_full()
            .justify_center()
            .on_children_prepainted(move |bounds, _, _| {
                if let Some(area) = bounds.first() {
                    cell.set(*area)
                }
            })
            .child(canvas)
    }
    pub(super) fn preview_panel(
        &self,
        width: f32,
        w: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut panel = panel_scroll("preview-panel");
        let live = self.preview.image.is_some();
        if !self.readonly() {
            panel = panel.child(
                row()
                    .gap(px(5.))
                    .when(live, |el| {
                        el.child(
                            icon_button("preview-back", "Go back", "arrow-left").on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.interact(json!({"kind":"back"}), cx)
                                }),
                            ),
                        )
                        .child(
                            icon_button("preview-reload", "Reload page", "rotate-cw").on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.interact(json!({"kind":"reload"}), cx)
                                }),
                            ),
                        )
                    })
                    .child(div().flex_1().child(self.fields.input("url")))
                    .child(
                        icon_button("preview-go", "Open local website", "arrow-right")
                            .on_click(cx.listener(|this, _, _, cx| this.preview_url(cx))),
                    )
                    .child(
                        icon_button("discover", "Find windows and devices", "monitor-smartphone")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.issue(json!({"op":"targets"}), cx)
                            })),
                    ),
            );
        }
        if let Some(image) = &self.preview.image {
            let device = self
                .workspace
                .devices
                .iter()
                .find(|d| d.id == self.preview.device)
                .map(|d| d.name.as_str())
                .unwrap_or("Remote");
            panel = panel.child(
                row()
                    .gap(px(7.))
                    .child(dot(MINT))
                    .child(dim(device.to_owned()).text_color(rgb(MINT)))
                    .child(dim(self.preview.label.clone()).truncate().flex_1())
                    .when(!self.readonly(), |e| {
                        e.child(
                            icon_button("stop-preview", "Stop sharing", "square").on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.issue(json!({"op":"stopPreview"}), cx)
                                }),
                            ),
                        )
                    }),
            );
            let max_h = (w.viewport_size().height.as_f32() - 330.).max(220.);
            panel = panel.child(self.preview_canvas(image, width - 34., max_h, cx));
            if !self.readonly() {
                let mut toolbar = row().gap(px(5.)).flex_wrap();
                for (name, mode, icon) in [
                    ("Interact", "click", "mouse-pointer-2"),
                    ("Inspect", "inspect", "scan-search"),
                    ("Region", "crop", "crop"),
                ] {
                    toolbar = toolbar.child(
                        button(format!("mode-{mode}"), name, icon)
                            .when(
                                self.preview.mode == mode
                                    || self.preview.mode.is_empty() && mode == "click",
                                |e| e.bg(rgba(SELECT)).text_color(rgb(ACCENT)),
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.preview.region = None;
                                this.preview.mode = mode;
                                cx.notify()
                            })),
                    );
                }
                panel=panel.child(toolbar.child(space()).child(icon_button("snapshot","Attach snapshot to message","camera").on_click(cx.listener(|this,_,_,cx|this.interact(json!({"kind":"snapshot"}),cx)))))
                    .child(match self.preview.mode{
                        "crop"=>dim("Drag a rectangle to attach that region to your message."),
                        "inspect"=>dim("Click a web element to inspect its attributes and styles."),
                        _=>dim("Click or scroll inside a web preview. Native windows support snapshots and regions."),
                    });
                if !self.preview.detail.is_empty() {
                    panel = panel.child(
                        inset()
                            .child(
                                row()
                                    .child(heading("Inspection"))
                                    .child(space())
                                    .child(
                                        button("add-inspection", "Add to chat", "plus").on_click(
                                            cx.listener(|this, _, w, cx| {
                                                let detail = this.preview.detail.clone();
                                                this.composer.field.update(cx, |field, cx| {
                                                    field.insert(format!("\n{detail}\n"), w, cx);
                                                    field.focus(w, cx)
                                                });
                                            }),
                                        ),
                                    )
                                    .child(
                                        icon_button("dismiss-inspection", "Dismiss details", "x")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.preview.detail.clear();
                                                cx.notify()
                                            })),
                                    ),
                            )
                            .child(dim(short(&self.preview.detail, 3000)).font_family(MONO)),
                    );
                }
                panel = panel.child(
                    row()
                        .gap(px(7.))
                        .child(div().flex_1().child(self.fields.input("type")))
                        .child(
                            button("preview-text", "Type", "keyboard")
                                .on_click(cx.listener(|this, _, w, cx| this.preview_type(w, cx))),
                        )
                        .child(
                            icon_button("preview-enter", "Press Enter", "corner-down-left")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.interact(json!({"kind":"key","text":"Enter"}), cx)
                                })),
                        ),
                );
            }
        } else if self.readonly() {
            panel = panel.child(dim("Waiting for a shared preview on this conversation."))
        } else {
            panel=panel.child(col().py(px(22.)).gap(px(9.)).child(glyph("monitor-play",26.).text_color(rgb(ACCENT))).child(heading("Watch the project run"))
                .child(dim("Start a server from the terminal or ask an agent to run it. Torque detects local URLs and images in command output."))
                .child(dim("Share a window or booted iOS simulator from this device. On macOS, allow Screen Recording in System Settings."))
                .child(button("find-targets",if self.busy("targets"){"Looking for outputs…"}else{"Find windows and simulators"},"scan").on_click(cx.listener(|this,_,_,cx|this.issue(json!({"op":"targets"}),cx)))));
        }
        if !self.preview.targets.is_empty() && !self.readonly() {
            panel = panel.child(rule()).child(heading("Available outputs"));
            for (i, target) in self.preview.targets.iter().enumerate() {
                let title = target.label.clone().unwrap_or_else(|| target.value.clone());
                let command = json!({"op":"preview","target":{"kind":target.kind,"value":target.value,"label":title}});
                let private = matches!(target.kind.as_str(), "ios" | "window");
                panel=panel.child(option(format!("capture-{i}"),title.clone(),match target.kind.as_str(){"web"=>"globe","ios"=>"smartphone","image"=>"image",_=>"app-window"},false)
                    .on_click(cx.listener(move|this,_,_,cx|{
                        this.preview.targets.clear();this.preview.detail.clear();this.preview.mode="click";
                        if private{this.prompt("Start sharing this output?",format!("{title} will be visible to everyone with access to this conversation, including notification overlays in the captured window."),"Share",command.clone(),cx)}
                        else{this.issue(command.clone(),cx)}
                    })));
            }
        }
        panel.into_any_element()
    }
}

use super::{inspector::panel_scroll, *};
use std::sync::Arc;

// GPUI loads encoded images asynchronously and paints nothing while waiting.
// Only hand the canvas decoded frames. Dropping the stream cancels its update
// so a late decode can't revive a stopped preview or cross conversations.
#[derive(Default)]
pub(super) struct Frames {
    current: Option<Arc<RenderImage>>,
    url: Option<SharedString>,
    decoding: Option<Task<()>>,
    next: Option<(Arc<Image>, FrameUrl)>,
}

impl Frames {
    pub(super) fn push(
        &mut self,
        source: Arc<Image>,
        url: FrameUrl,
        window: &mut Window,
        cx: &mut Context<Torque>,
    ) {
        if self.decoding.is_some() {
            // Under load, finish the current decode and skip to the newest frame.
            self.next = Some((source, url));
            return;
        }
        let renderer = cx.svg_renderer();
        let decode = cx.background_spawn(async move { source.to_image_data(renderer) });
        self.decoding = Some(cx.spawn_in(window, async move |this, cx| {
            let result = decode.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let frames = &mut this.preview.frames;
                frames.decoding = None;
                if let Some((next, address)) = frames.next.take() {
                    frames.push(next, address, window, cx);
                }
                match result {
                    Ok(image) => {
                        // The buttons follow the visible page, never the draft in the address bar.
                        let page = local_page(&this.preview, &this.workspace.hardware.id, url);
                        let frames = &mut this.preview.frames;
                        if frames.url != page || frames.current.is_none() {
                            let editing = this.fields.focused("url", window, cx)
                                && this.fields.get("url", cx)
                                    != frames.url.as_deref().unwrap_or("");
                            if !editing {
                                this.fields.set(
                                    "url",
                                    page.clone().unwrap_or_default(),
                                    window,
                                    cx,
                                );
                            }
                            frames.url = page;
                        }
                        frames.current = Some(image);
                        cx.notify();
                    }
                    Err(error) => this.notify(format!("Preview: {error}"), true, cx),
                }
            });
        }));
    }
}

fn local_page(view: &PreviewView, local: &str, reported: FrameUrl) -> Option<SharedString> {
    if local.is_empty() || view.device != local {
        return None;
    }
    let address = match &reported {
        FrameUrl::Page(url) => url.as_str(),
        FrameUrl::Unavailable => return None,
        // Older workers send only the original address as the label.
        FrameUrl::Unreported => view.label.as_str(),
    };
    if view.frames.url.as_deref() == Some(address) {
        return view.frames.url.clone();
    }
    if address.contains(['\\', ' ']) || address.chars().any(char::is_control) {
        return None;
    }
    let mut url = url::Url::parse(address).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
    {
        return None;
    }
    match url.host()? {
        url::Host::Domain("localhost") => {}
        url::Host::Ipv4(ip) if ip.is_loopback() => {}
        url::Host::Ipv4(ip) if ip.is_unspecified() => url.set_host(Some("127.0.0.1")).ok()?,
        url::Host::Ipv6(ip) if ip.is_loopback() => {}
        _ => return None,
    }
    Some(String::from(url).into())
}

fn location(
    device: &str,
    label: &str,
    url: Option<SharedString>,
    copied: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Div {
    let status = row().min_w_0().flex_1().gap(px(5.)).child(dot(MINT)).child(
        dim(device.to_owned())
            .text_color(rgb(MINT))
            .truncate()
            .min_w_0()
            .when(url.is_some(), |e| e.flex_1()),
    );
    let Some(url) = url else {
        return status.child(dim(label.to_owned()).truncate().min_w_0().flex_1());
    };
    let action = |id, name, icon| {
        button(id, name, icon)
            .px(px(6.))
            .gap(px(4.))
            .text_size(px(12.))
    };
    let copy = url.clone();
    status
        .child(
            action("preview-copy-url", "Copy URL", "copy").on_click(move |event, w, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(copy.to_string()));
                copied(event, w, cx);
            }),
        )
        .child(
            action(
                "preview-open-browser",
                "Open in system browser",
                "external-link",
            )
            .on_click(move |_, _, cx| cx.open_url(&url)),
        )
}

fn position(bounds: Bounds<Pixels>, p: Point<Pixels>) -> (f32, f32) {
    (
        ((p.x - bounds.origin.x) / bounds.size.width).clamp(0., 1.),
        ((p.y - bounds.origin.y) / bounds.size.height).clamp(0., 1.),
    )
}
impl Torque {
    pub(super) fn preview_url(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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
        window.focus(&self.focus, cx);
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
        image: &Arc<RenderImage>,
        available: f32,
        height: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let size = image.size(0).map(|n| n.0 as f32);
        let scale = (available / size.width).min(height / size.height);
        let (width, height) = (px(scale * size.width), px(scale * size.height));
        let cell = self.preview.bounds.clone();
        let mut canvas = div()
            .id("live-canvas")
            .relative()
            .w(width)
            .h(height)
            .flex_shrink_0()
            .overflow_hidden()
            .child(img(image.clone()).size_full().object_fit(ObjectFit::Fill));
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
        let live = self.preview.frames.current.as_ref();
        if !self.readonly() {
            panel = panel.child(
                row()
                    .gap(px(5.))
                    .when(live.is_some(), |el| {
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
                            .on_click(cx.listener(|this, _, w, cx| this.preview_url(w, cx))),
                    )
                    .child(
                        icon_button("discover", "Find windows and devices", "monitor-smartphone")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.issue(json!({"op":"targets"}), cx)
                            })),
                    ),
            );
        }
        if let Some(image) = live {
            let device = self
                .workspace
                .devices
                .iter()
                .find(|d| d.id == self.preview.device)
                .map(|d| d.name.as_str())
                .unwrap_or("Remote");
            panel = panel.child(
                row()
                    .gap(px(4.))
                    .child(location(
                        device,
                        &self.preview.label,
                        self.preview.frames.url.clone(),
                        cx.listener(|this, _, _, cx| this.notify("URL copied.", false, cx)),
                    ))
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
                                |e| picked(e).text_color(rgb(ACCENT)),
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
                                                    field.insert(&format!("\n{detail}\n"), w, cx);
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

#[cfg(all(test, feature = "driver"))]
mod tests {
    use super::{Event, PreviewView, local_page, location};
    use gpui::{
        Context, IntoElement, Render, SharedString, TestAppContext, Window, test::TestWindowExt,
    };
    use serde_json::{Value, json};

    struct Location {
        url: Option<SharedString>,
        copied: bool,
    }

    impl Render for Location {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            location(
                "juno",
                "http://localhost:3000/",
                self.url.clone(),
                cx.listener(|this, _, _, _| this.copied = true),
            )
        }
    }

    fn address(frame: Value) -> Option<SharedString> {
        let Event::Frame {
            url, device, label, ..
        } = serde_json::from_value(frame).unwrap()
        else {
            panic!("expected a frame");
        };
        let view = PreviewView {
            device: device.unwrap_or_default(),
            label: label.unwrap_or_default(),
            ..Default::default()
        };
        local_page(&view, "here", url)
    }

    #[test]
    fn only_complete_local_web_addresses_can_restore_a_link() {
        for label in [
            "output.png",
            "https://localhost.example.org/",
            "http://localhost:0/",
            "http://user:pass@localhost/",
            "http://localhost@other.test/",
            "http://127.0.0.1:8080/ · Window",
            "file:///etc/hosts",
            "javascript:alert(1)",
        ] {
            assert!(address(json!({"event":"frame","device":"here","label":label})).is_none());
        }
        let label = "https://[::1]:8421/path#map";
        assert_eq!(
            address(json!({"event":"frame","device":"here","label":label})).as_deref(),
            Some(label)
        );
        // An explicit null is not a legacy worker: a native window or blocked
        // page must not turn even a local URL-shaped title into a link.
        assert!(
            address(json!({"event":"frame","device":"here","label":label,"url":null})).is_none()
        );
    }

    #[gpui::test]
    fn link_actions_use_the_current_page_and_never_a_remote_label(cx: &mut TestAppContext) {
        cx.update(gpui::init);
        let label = "http://127.0.0.1:8421/world/?seed=Rowan";
        let (view, cx) = cx.add_window_view(|_, _| Location {
            url: address(json!({"event":"frame","device":"other","label":label})),
            copied: false,
        });
        cx.update(|w, cx| {
            w.render_frame(cx);
            assert!(w.try_find("preview-copy-url").is_none());
            assert!(w.try_find("preview-open-browser").is_none());
        });
        let next = "http://127.0.0.1:8421/world/?seed=Birch%20Grove#east";
        for (frame, url) in [
            (
                json!({"event":"frame","device":"here","label":label}),
                label,
            ),
            (
                json!({"event":"frame","device":"here","label":label,"url":next}),
                next,
            ),
        ] {
            cx.update(|w, cx| {
                view.update(cx, |location, cx| {
                    location.url = address(frame);
                    location.copied = false;
                    cx.notify();
                });
                w.render_frame(cx);
                w.click("preview-copy-url", cx);
                assert!(view.read(cx).copied);
                w.click("preview-open-browser", cx);
            });
            assert_eq!(
                cx.read_from_clipboard().unwrap().text().as_deref(),
                Some(url)
            );
            assert_eq!(cx.opened_url().as_deref(), Some(url));
        }
    }
}

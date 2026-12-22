use super::*;
use gpui::component::tooltip::Tooltip;
use std::{cell::OnceCell, sync::Arc};

const TOOLBAR: f32 = 52.;
const STEP: f32 = 1.25;

pub(super) struct Viewer {
    image: Arc<Image>,
    name: SharedString,
    dimensions: SharedString,
    camera: Camera,
    drag: Option<Point<Pixels>>,
    focus: OnceCell<ViewerFocus>,
}

struct ViewerFocus {
    scope: FocusHandle,
    close: FocusHandle,
}

impl Viewer {
    pub(super) fn new(photo: Photo) -> Self {
        Self {
            image: photo.source,
            name: if photo.name.is_empty() {
                "Image".into()
            } else {
                photo.name.into()
            },
            dimensions: format!("{} × {} px", photo.width, photo.height).into(),
            camera: Camera {
                native: point(px(photo.width as f32), px(photo.height as f32)),
                scale: None,
                pan: Point::default(),
            },
            drag: None,
            focus: OnceCell::new(),
        }
    }
}

// The toolbar sits above the image, inside the overlay's 32 px padding.
fn stage(w: &Window) -> Bounds<Pixels> {
    let viewport = w.viewport_size();
    let inset = px(32.);
    let top = inset + px(TOOLBAR + GAP);
    Bounds::new(
        point(inset, top),
        size(
            (viewport.width - inset * 2.).max(px(1.)),
            (viewport.height - top - inset).max(px(1.)),
        ),
    )
}

struct Camera {
    native: Point<Pixels>,
    // None follows the window; a manual zoom holds its scale across resizes.
    scale: Option<f32>,
    // Displacement of the image center from the stage center, in screen pixels.
    pan: Point<Pixels>,
}

impl Camera {
    fn fit(&self, area: Bounds<Pixels>) -> f32 {
        (area.size.width / self.native.x).min(area.size.height / self.native.y)
    }

    fn scale(&self, area: Bounds<Pixels>) -> f32 {
        self.scale.unwrap_or_else(|| self.fit(area))
    }

    fn bounded(&self, area: Bounds<Pixels>, pan: Point<Pixels>) -> Point<Pixels> {
        let image = self.native * self.scale(area);
        let overflow = image - point(area.size.width, area.size.height);
        let limit = overflow.map(|n| n.max(px(0.)) / 2.);
        pan.min(&limit).max(&(limit * -1.))
    }

    fn offset(&self, area: Bounds<Pixels>) -> Point<Pixels> {
        self.bounded(area, self.pan)
    }

    fn move_by(&mut self, area: Bounds<Pixels>, delta: Point<Pixels>) {
        self.pan = self.bounded(area, self.offset(area) + delta);
    }

    fn zoom(&mut self, area: Bounds<Pixels>, at: Point<Pixels>, factor: f32) {
        let fit = self.fit(area);
        let old = self.scale(area);
        // Even a panorama or a tiny icon can be viewed both fitted and at 100%.
        let scale = (old * factor).clamp(0.1_f32.min(fit / 2.), 16_f32.max(fit * 2.));
        if scale == old {
            return;
        }
        // Keep the same image pixel under the pointer, unless an edge intervenes.
        let anchor = at - area.center();
        let pan = anchor + (self.offset(area) - anchor) * (scale / old);
        self.scale = Some(scale);
        self.pan = self.bounded(area, pan);
    }

    fn reset(&mut self, scale: Option<f32>) {
        self.scale = scale;
        self.pan = Point::default();
    }
}

impl Torque {
    fn image_key(&mut self, ev: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = &mut self.zoom else { return };
        let area = stage(w);
        let camera = &mut view.camera;
        match ev.keystroke.key.as_str() {
            "=" | "+" => camera.zoom(area, area.center(), STEP),
            "-" => camera.zoom(area, area.center(), STEP.recip()),
            "0" => camera.reset(None),
            "1" => camera.reset(Some(1.)),
            "left" => camera.move_by(area, point(px(48.), px(0.))),
            "right" => camera.move_by(area, point(px(-48.), px(0.))),
            "up" => camera.move_by(area, point(px(0.), px(48.))),
            "down" => camera.move_by(area, point(px(0.), px(-48.))),
            "tab" => {
                // Wrap at the dialog edges rather than tabbing into the conversation.
                let focus = view.focus.get().unwrap();
                if ev.keystroke.modifiers.shift {
                    w.focus_prev(cx);
                    if !focus.scope.contains_focused(w, cx) {
                        w.focus(&focus.close, cx);
                    }
                } else {
                    w.focus_next(cx);
                    if !focus.scope.contains_focused(w, cx) {
                        w.focus(&focus.scope, cx);
                        w.focus_next(cx);
                    }
                }
            }
            _ => return,
        }
        w.prevent_default();
        cx.stop_propagation();
        cx.notify();
    }

    pub(super) fn image_viewer(&self, w: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let view = self.zoom.as_ref().unwrap();
        let focus = view.focus.get_or_init(|| {
            let scope = cx.focus_handle();
            w.focus(&scope, cx);
            ViewerFocus {
                scope,
                close: cx.focus_handle().tab_stop(true),
            }
        });
        let area = stage(w);
        let camera = &view.camera;
        let scale = camera.scale(area);
        let percent: SharedString = if scale < 0.01 {
            "<1%".into()
        } else {
            format!("{:.0}%", scale * 100.).into()
        };
        let preset = |id: &'static str, title, hint: &'static str, value| {
            let active = camera.scale == value;
            chip(id, title, active)
                .aria_selected(active)
                .tooltip(move |w, cx| Tooltip::new(hint).build(w, cx))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(view) = &mut this.zoom {
                        view.camera.reset(value);
                        cx.notify();
                    }
                }))
        };
        let step = |id: &'static str, title: &'static str, icon, factor| {
            icon_button(id, title, icon)
                .text_color(rgb(FG))
                .on_click(cx.listener(move |this, _, w, cx| {
                    if let Some(view) = &mut this.zoom {
                        let area = stage(w);
                        view.camera.zoom(area, area.center(), factor);
                        cx.notify();
                    }
                }))
        };
        let toolbar = glass()
            .flex_row()
            .items_center()
            .flex_shrink_0()
            .h(px(TOOLBAR))
            .pl(px(16.))
            .pr(px(9.))
            .gap(px(8.))
            .child(glyph("image", 16.).text_color(rgb(ACCENT)))
            .child(heading(view.name.clone()).truncate().max_w(relative(0.32)))
            .child(dim(view.dimensions.clone()).flex_shrink_0())
            .child(space())
            .when(area.size.width > px(960.), |bar| {
                bar.child(dim("Scroll to zoom · Drag to pan · Double-click to toggle").mr(px(8.)))
            })
            .child(preset("image-fit", "Fit", "Fit to window (0)", None))
            .child(preset("image-actual", "100%", "Actual size (1)", Some(1.)))
            .child(
                row()
                    .bg(rgba(WELL))
                    .rounded_full()
                    .flex_shrink_0()
                    .child(step(
                        "image-zoom-out",
                        "Zoom out (-)",
                        "minus",
                        STEP.recip(),
                    ))
                    .child(
                        label(percent.clone())
                            .id("image-zoom")
                            .role(Role::Label)
                            .aria_label(percent)
                            .test_support()
                            .font_family(MONO)
                            .text_center()
                            .min_w(px(52.)),
                    )
                    .child(step("image-zoom-in", "Zoom in (+)", "plus", STEP)),
            )
            .child(
                icon_button("image-close", "Close image (Esc)", "x")
                    .track_focus(&focus.close)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.zoom = None;
                        cx.notify();
                    })),
            );
        let extent = camera.native * scale;
        let origin = area.center() - area.origin + camera.offset(area) - extent / 2.;
        let pannable = scale > camera.fit(area);
        let cursor = if view.drag.is_some() {
            CursorStyle::ClosedHand
        } else if pannable {
            CursorStyle::OpenHand
        } else {
            CursorStyle::Arrow
        };
        let image = div()
            .id("image-canvas")
            .role(Role::Image)
            .aria_label(view.name.clone())
            .test_support()
            .relative()
            .w_full()
            .flex_1()
            .min_h_0()
            .bg(rgb(CANVAS))
            .overflow_hidden()
            .cursor(cursor)
            .on_scroll(cx.listener(|this, ev: &ScrollEvent, w, cx| {
                cx.stop_propagation();
                let dy = ev.delta.pixel_delta(px(48.)).y.as_f32();
                if dy != 0.
                    && let Some(view) = &mut this.zoom
                {
                    view.camera.zoom(stage(w), ev.position, (dy / 240.).exp());
                    cx.notify();
                }
            }))
            .on_pinch(cx.listener(|this, ev: &PinchEvent, w, cx| {
                cx.stop_propagation();
                if let Some(view) = &mut this.zoom {
                    view.camera.zoom(stage(w), ev.position, 1. + ev.delta);
                    cx.notify();
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseDownEvent, w, cx| {
                    let Some(view) = &mut this.zoom else { return };
                    let camera = &mut view.camera;
                    let area = stage(w);
                    if ev.click_count == 2 {
                        if camera.scale.is_some() {
                            camera.reset(None);
                        } else {
                            let fit = camera.fit(area);
                            let factor = if fit < 1. { fit.recip() } else { 2. };
                            camera.zoom(area, ev.position, factor);
                        }
                    } else if camera.scale(area) > camera.fit(area) {
                        view.drag = Some(ev.position);
                    }
                    cx.notify();
                }),
            )
            .child(
                img(view.image.clone())
                    .absolute()
                    .left(origin.x)
                    .top(origin.y)
                    .w(extent.x)
                    .h(extent.y)
                    .object_fit(ObjectFit::Fill),
            );
        let release =
            |this: &mut Self, ev: &MouseUpEvent, w: &mut Window, cx: &mut Context<Self>| {
                if let Some(view) = &mut this.zoom
                    && let Some(start) = view.drag.take()
                {
                    view.camera.move_by(stage(w), ev.position - start);
                    cx.notify();
                }
            };
        col()
            .id("image-viewer")
            .role(Role::Dialog)
            .aria_label("Image viewer")
            .test_support()
            .track_focus(&focus.scope)
            .capture_key_down(cx.listener(Self::image_key))
            .occlude()
            .cursor_default()
            .size_full()
            .gap(px(GAP))
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, w, cx| {
                if let Some(view) = &mut this.zoom
                    && let Some(last) = view.drag
                {
                    if ev.dragging() {
                        view.camera.move_by(stage(w), ev.position - last);
                        view.drag = Some(ev.position);
                    } else {
                        view.drag = None;
                    }
                    cx.notify();
                }
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(release))
            .on_mouse_up_out(MouseButton::Left, cx.listener(release))
            .child(toolbar)
            .child(image)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{Bounds, Camera, Point, point, px, size};

    #[test]
    fn zoom_preserves_the_point_under_the_cursor_after_panning() {
        let area = Bounds::new(point(px(30.), px(90.)), size(px(400.), px(300.)));
        let mut camera = Camera {
            native: point(px(800.), px(600.)),
            scale: None,
            pan: Point::default(),
        };
        let cursor = point(px(330.), px(200.));
        camera.zoom(area, cursor, 2.);
        assert_eq!(camera.offset(area), point(px(-100.), px(40.)));
        camera.move_by(area, point(px(60.), px(10.)));
        camera.zoom(area, cursor, 2.);
        assert_eq!(camera.offset(area), point(px(-180.), px(140.)));
    }

    #[test]
    fn resize_refits_or_clamps_each_axis_without_rescaling_actual_size() {
        let small = Bounds::new(Point::default(), size(px(400.), px(300.)));
        let large = Bounds::new(Point::default(), size(px(700.), px(600.)));
        let mut camera = Camera {
            native: point(px(800.), px(500.)),
            scale: None,
            pan: Point::default(),
        };
        assert_eq!(camera.scale(small), 0.5);
        assert_eq!(camera.scale(large), 0.875);
        camera.reset(Some(1.));
        camera.move_by(small, point(px(-300.), px(400.)));
        assert_eq!(camera.offset(small), point(px(-200.), px(100.)));
        assert_eq!(camera.scale(large), 1.);
        assert_eq!(camera.offset(large), point(px(-50.), px(0.)));
        camera.move_by(large, point(px(5.), px(10.)));
        assert_eq!(camera.offset(large), point(px(-45.), px(0.)));
    }
}

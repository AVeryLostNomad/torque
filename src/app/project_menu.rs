//! A project's own menu: the icon and color its user gave its tile, its group,
//! and taking it out of the sidebar. It floats over the window, hung from the
//! project's row or beside its tile when the sidebar is folded.

use super::*;
use gpui::component::tooltip::Tooltip;

/// Icons a project can take, from the toolkit's bundled Lucide set. The tile
/// of a project whose icon is not listed here (a newer Torque chose it) falls
/// back to the default.
const ICONS: [&str; 97] = [
    "rocket",
    "star",
    "heart",
    "zap",
    "flame",
    "sparkles",
    "sun",
    "moon",
    "folder",
    "github",
    "git-branch",
    "terminal",
    "code",
    "braces",
    "bug",
    "cpu",
    "database",
    "server",
    "cloud",
    "plug",
    "workflow",
    "blocks",
    "package",
    "layers",
    "layout-dashboard",
    "monitor",
    "smartphone",
    "globe",
    "bot",
    "brain",
    "wrench",
    "hammer",
    "cog",
    "puzzle",
    "key-round",
    "lock",
    "shield",
    "gauge",
    "target",
    "flask-conical",
    "atom",
    "dna",
    "microscope",
    "telescope",
    "graduation-cap",
    "lightbulb",
    "book-open",
    "notebook",
    "file-text",
    "pen-tool",
    "pencil",
    "palette",
    "brush",
    "camera",
    "image",
    "film",
    "music",
    "headphones",
    "mic",
    "gamepad-2",
    "dice-5",
    "briefcase",
    "credit-card",
    "shopping-cart",
    "store",
    "building-2",
    "chart-line",
    "chart-pie",
    "calendar",
    "mail",
    "message-square",
    "bell",
    "users",
    "leaf",
    "sprout",
    "mountain",
    "anchor",
    "compass",
    "map",
    "flag",
    "bookmark",
    "tag",
    "trophy",
    "crown",
    "gem",
    "gift",
    "coffee",
    "pizza",
    "cat",
    "dog",
    "bird",
    "fish",
    "ghost",
    "swords",
    "plane",
    "car",
    "house",
];
const COLUMNS: usize = 8;
const CELL: f32 = 30.;
/// "Default" is spelled out and takes this many places in the grid's first row.
const WIDE: usize = 3;
const LEAD: usize = COLUMNS - WIDE;
/// As wide as the sidebar's own menus.
const WIDTH: f32 = RAIL - 12.;

/// Where the menu hangs. It is chosen when the menu opens, from one frame
/// drawn out of sight to learn its height, and kept, so that it does not
/// jump while it is used.
#[derive(Clone, Copy)]
enum Place {
    /// Under the project's row, over the list.
    Below,
    /// The same, above a row with no room under it.
    Above,
    /// Next to the sidebar, level with the row or tile.
    Beside,
    /// Next to the sidebar, resting on the window's bottom edge.
    Raised,
}

#[derive(Default)]
pub(super) struct ProjectMenu {
    /// The project whose menu is open or fading out.
    pub shown: String,
    /// Where that project's `…` button sits in the window, or its tile in
    /// the folded sidebar (`true`).
    anchor: Rc<Cell<(Bounds<Pixels>, bool)>>,
    /// The menu's height, once it was drawn.
    height: Rc<Cell<f32>>,
    place: Cell<Option<Place>>,
    icons: ScrollHandle,
}

impl Project {
    /// What marks a project that was given no icon.
    fn default_icon(&self) -> &'static str {
        if self.repo.as_ref().is_some_and(|r| r.private) {
            "lock-keyhole"
        } else if self.local {
            "folder"
        } else {
            "github"
        }
    }
    /// The icon its user chose for it.
    pub(super) fn chosen_icon(&self) -> Option<&'static str> {
        ICONS.iter().copied().find(|name| *name == self.icon)
    }
    /// The color its user chose for it.
    pub(super) fn tone(&self) -> Option<u32> {
        swatch(&self.color)
    }
    /// The icon on its tile.
    pub(super) fn mark(&self) -> &'static str {
        self.chosen_icon().unwrap_or_else(|| self.default_icon())
    }
    pub(super) fn dressed(&self) -> bool {
        self.chosen_icon().is_some() || self.tone().is_some()
    }
}

/// The ring palette as a row of dots, and one more that clears the choice.
pub(super) fn palette(
    key: &str,
    current: &str,
    none: &'static str,
    cx: &mut Context<Torque>,
    pick: impl Fn(&mut Torque, &'static str, &mut Context<Torque>) + Clone + 'static,
) -> Div {
    let mut choices = row().gap(px(7.));
    for (name, color) in SWATCHES.into_iter().chain([("", FAINT)]) {
        let title = if name.is_empty() { none } else { name };
        let pick = pick.clone();
        choices = choices.child(
            control(format!("swatch-{key}-{name}"), title)
                .size(px(20.))
                .rounded_full()
                .justify_center()
                .border_2()
                .border_color(rgb(color))
                .aria_selected(current == name)
                .when(current == name, |el| el.bg(rgba((color << 8) | 0x66)))
                .when(name.is_empty(), |el| {
                    el.child(glyph("x", 10.).text_color(rgb(FAINT)))
                })
                .tooltip(move |w, c| Tooltip::new(title).build(w, c))
                .on_click(cx.listener(move |this, _, _, cx| pick(this, name, cx))),
        );
    }
    choices
}

impl Torque {
    /// A fresh menu for the project in `Torque::menu`: empty fields, the icon
    /// search ready for typing, the grid at the icon in use.
    pub(super) fn prepare_project_menu(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let menu = &self.project_menu;
        if menu.shown != self.menu {
            // Another row's menu is placed afresh, once that row reported in.
            menu.place.set(None);
            menu.height.set(0.);
            menu.anchor.take();
        }
        let chosen = self
            .projects
            .iter()
            .find(|p| p.id == self.menu)
            .and_then(|p| ICONS.iter().position(|name| *name == p.icon));
        menu.icons.scroll_to_item(match chosen {
            Some(index) if index >= LEAD => 1 + (index - LEAD) / COLUMNS,
            _ => 0,
        });
        self.fields.set("group", "", w, cx);
        self.fields.set("icon", "", w, cx);
        self.fields.focus("icon", w, cx)
    }
    pub(super) fn open_project_menu(&mut self, id: &str, w: &mut Window, cx: &mut Context<Self>) {
        if self.popup != Popup::Project || self.menu != id {
            self.toggle_menu(Popup::Project, id.to_owned(), w, cx)
        }
    }
    pub(super) fn close_project_menu(&mut self, cx: &mut Context<Self>) {
        if self.popup == Popup::Project {
            self.set_popup(Popup::None, cx)
        }
    }
    /// Laid over the control a project's menu hangs from, this reports where
    /// that control is for as long as its menu shows.
    pub(super) fn project_anchor(&self, id: &str, folded: bool) -> Option<Canvas<()>> {
        (self.project_menu.shown == id).then(|| {
            let spot = self.project_menu.anchor.clone();
            canvas(
                move |bounds, _, _| spot.set((bounds, folded)),
                |_, _, _, _| {},
            )
            .absolute()
            .size_full()
        })
    }
    /// The choice shows at once; the engine saves it for this user and
    /// answers with the list again, as it was if the hub refused.
    fn set_look(
        &mut self,
        id: &str,
        icon: Option<&str>,
        color: Option<&str>,
        cx: &mut Context<Self>,
    ) {
        if let Some(project) = self.projects.iter_mut().find(|p| p.id == id) {
            if let Some(icon) = icon {
                project.icon = icon.to_owned()
            }
            if let Some(color) = color {
                project.color = color.to_owned()
            }
        }
        self.issue(json!({"op":"look","id":id,"icon":icon,"color":color}), cx)
    }
    /// Icons the search leaves, best match first. `""` is the default tile,
    /// which leads whenever it is among them.
    fn icon_matches(&self, cx: &App) -> Vec<&'static str> {
        let query = fuzzy::query(&self.fields.get("icon", cx));
        if query.is_empty() {
            return [""].into_iter().chain(ICONS).collect();
        }
        let mut found = ICONS
            .into_iter()
            .filter_map(|name| Some((query.score(name)?, name)))
            .collect::<Vec<_>>();
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        query
            .score("default")
            .map(|_| "")
            .into_iter()
            .chain(found.into_iter().map(|(_, name)| name))
            .collect()
    }
    /// Enter in the icon search takes the best match.
    pub(super) fn pick_first_icon(&mut self, cx: &mut Context<Self>) {
        if self.popup == Popup::Project
            && let Some(icon) = self.icon_matches(cx).first().copied()
        {
            let id = self.menu.clone();
            self.set_look(&id, Some(icon), None, cx)
        }
    }
    fn icon_cell(&self, project: &Project, name: &'static str, cx: &mut Context<Self>) -> Control {
        let chosen = project.chosen_icon().unwrap_or_default() == name;
        let tone = project.tone().unwrap_or(ACCENT);
        let id = project.id.clone();
        let cell = control(
            format!("icon-{}", if name.is_empty() { "default" } else { name }),
            if name.is_empty() { "Default" } else { name },
        )
        .h(px(CELL))
        .flex_shrink_0()
        .rounded(px(9.))
        .justify_center()
        .text_color(rgb(if chosen { tone } else { MUTED }))
        .aria_selected(chosen)
        .when(chosen, picked)
        .on_click(cx.listener(move |this, _, _, cx| this.set_look(&id, Some(name), None, cx)));
        if name.is_empty() {
            cell.w(px(WIDE as f32 * (CELL + 3.) - 3.))
                .gap(px(6.))
                .text_size(px(12.))
                .icon(glyph(project.default_icon(), 14.))
                .child("Default")
        } else {
            cell.w(px(CELL))
                .icon(glyph(name, 16.))
                .tooltip(move |w, c| Tooltip::new(name.replace('-', " ")).build(w, c))
        }
    }
    /// The groups a project can join, and a field to start a new one.
    fn group_choices(&self, project: &Project, cx: &mut Context<Self>) -> Div {
        let id = &project.id;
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
        col()
            .px(px(3.))
            .gap(px(6.))
            .child(eyebrow("Group").px(px(6.)).pt(px(4.)))
            .when(!self.groups().is_empty(), |el| el.child(groups.px(px(3.))))
            .child(
                row()
                    .gap(px(4.))
                    .child(div().flex_1().child(self.fields.input("group")))
                    .child(
                        icon_button(format!("save-group-{id}"), "Move to this group", "check")
                            .on_click(cx.listener(|this, _, w, cx| this.set_group(w, cx))),
                    ),
            )
    }
    /// The open project menu, drawn over everything but dialogs.
    pub(super) fn project_menu(
        &self,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Stateful<Div>> {
        let open = self.popup == Popup::Project;
        let progress = reveal("menu-project", open, 200, w, cx);
        let state = &self.project_menu;
        if progress <= 0.001 && !open {
            state.place.set(None);
            state.height.set(0.);
            return None;
        }
        let project = self.projects.iter().find(|p| p.id == state.shown)?;
        let (anchor, folded) = state.anchor.get();
        let (top, bottom) = (anchor.top().as_f32(), anchor.bottom().as_f32());
        let window = w.viewport_size().height.as_f32();
        let tall = state.height.get();
        // macOS draws the window's buttons over whatever covers the title row.
        let ceiling = if cfg!(target_os = "macos") { TOP } else { GAP };
        if state.place.get().is_none() && tall > 0. && !anchor.is_empty() {
            state
                .place
                .set(Some(if !folded && bottom + 8. + tall <= window - GAP {
                    Place::Below
                } else if !folded && top - 8. - tall >= ceiling {
                    Place::Above
                } else if top - 4. + tall <= window - GAP {
                    Place::Beside
                } else {
                    Place::Raised
                }));
        }
        // It drops in from the control it hangs from, like every menu here.
        let slide = (1. - progress) * 8.;
        let (inside, outside) = (GAP + 6., self.edge - 4.);
        let menu = glass().absolute().w(px(WIDTH)).opacity(progress);
        let menu = match state.place.get() {
            Some(Place::Below) => menu.left(px(inside)).top(px(bottom + 8. - slide)),
            Some(Place::Above) => menu.left(px(inside)).bottom(px(window - top + 8. - slide)),
            Some(Place::Beside) => menu.left(px(outside - slide)).top(px((top - 4.).max(GAP))),
            Some(Place::Raised) => menu.left(px(outside - slide)).bottom(px(GAP)),
            None => menu.left(px(-2. * WIDTH)).top(px(0.)).opacity(0.),
        };
        let measured = state.height.clone();
        let spot = state.anchor.clone();
        let id = project.id.clone();
        let local = project.local;
        let cells = self.icon_matches(cx);
        let mut grid = col()
            .id("project-icons")
            .track_scroll(&state.icons)
            // Half a row peeks out to say there are more.
            .h(px(3.5 * CELL + 3. * 3.))
            .flex_shrink_0()
            .overflow_y_scroll()
            .px(px(5.))
            .gap(px(3.));
        let lead = if cells.first() == Some(&"") {
            cells.len().min(1 + LEAD)
        } else {
            0
        };
        let (first, rest) = cells.split_at(lead);
        for line in first.chunks(COLUMNS).chain(rest.chunks(COLUMNS)) {
            let mut icons = row().gap(px(3.)).flex_shrink_0();
            for name in line {
                icons = icons.child(self.icon_cell(project, name, cx));
            }
            grid = grid.child(icons);
        }
        if cells.is_empty() {
            grid = grid.child(dim("No icon by that name.").px(px(4.)).py(px(6.)));
        }
        let color = {
            let id = id.clone();
            palette(
                "project",
                &project.color,
                "Default",
                cx,
                move |this, name, cx| this.set_look(&id, None, Some(name), cx),
            )
        };
        let remove = button(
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
        }));
        Some(
            menu.id("project-menu")
                .occlude()
                .gap(px(6.))
                .on_mouse_down_out(cx.listener(move |this, press: &MouseDownEvent, _, cx| {
                    // The `…` button closes its own menu.
                    let (anchor, folded) = spot.get();
                    if folded || !anchor.contains(&press.position) {
                        this.close_project_menu(cx)
                    }
                }))
                .child(
                    canvas(
                        move |bounds, _, _| measured.set(bounds.size.height.as_f32()),
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .size_full(),
                )
                .child(
                    row()
                        .px(px(5.))
                        .pt(px(4.))
                        .gap(px(10.))
                        .child(
                            tile(30., project.tone().unwrap_or(ACCENT))
                                .child(glyph(project.mark(), 15.)),
                        )
                        .child(
                            col()
                                .flex_1()
                                .child(heading(project.title().to_owned()).truncate())
                                .child(
                                    dim("Only you see its icon and color")
                                        .text_size(px(11.))
                                        .truncate(),
                                ),
                        ),
                )
                .child(
                    row()
                        .mx(px(3.))
                        .pl(px(11.))
                        .pr(px(6.))
                        .h(px(34.))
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
                                    .input("icon")
                                    .appearance(false)
                                    .bordered(false)
                                    .cleanable(true),
                            ),
                        ),
                )
                .child(grid)
                .child(color.px(px(8.)).pt(px(4.)).pb(px(2.)))
                .child(rule())
                .child(self.group_choices(project, cx))
                .child(rule())
                .when(local || !project.linked.is_empty(), |el| {
                    el.child(self.sync_action("menu-sync", project, cx))
                })
                .child(remove),
        )
    }
}

#[cfg(test)]
mod tests {
    // Named one by one: a glob would bring in the toolkit's own `test`
    // attribute in place of the standard one.
    use super::ICONS;
    use gpui::AssetSource;

    #[test]
    fn every_offered_icon_is_bundled_once() {
        for (index, name) in ICONS.iter().enumerate() {
            let art = gpui::assets::AllAssets.load(&format!("icons/{name}.svg"));
            assert!(art.is_ok_and(|art| art.is_some()), "{name} is not bundled");
            assert!(!ICONS[..index].contains(name), "{name} is offered twice");
        }
    }
}

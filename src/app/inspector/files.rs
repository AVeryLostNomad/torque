use super::*;

const ROW: f32 = 28.;
const INDENT: f32 = 14.;
/// Rows drawn before the list is cut short; the filter reaches the rest.
const LIMIT: usize = 600;

/// Git status of the checkout, indexed for the tree.
struct Decor<'a> {
    marks: HashMap<&'a str, Mark>,
    dirty: HashSet<&'a str>,
}
impl<'a> Decor<'a> {
    fn new(git: Option<&'a Git>) -> Self {
        let mut marks = HashMap::new();
        let mut dirty = HashSet::new();
        for change in git.into_iter().flat_map(|git| &git.changes) {
            let Some(mark) = Mark::of(change) else {
                continue;
            };
            marks.insert(change.path.as_str(), mark);
            let mut dir = change.path.as_str();
            while let Some((parent, _)) = dir.rsplit_once('/') {
                // An ancestor already marked has marked its own ancestors too.
                if !dirty.insert(parent) {
                    break;
                }
                dir = parent;
            }
        }
        Self { marks, dirty }
    }
}

/// One hairline per ancestor level. `bleed` extends them over the row's own
/// border so consecutive rows join into one line.
fn guides(depth: usize, bleed: f32) -> impl Iterator<Item = Div> {
    (0..depth).map(move |level| {
        div()
            .absolute()
            .top(px(-bleed))
            .bottom(px(-bleed))
            .left(px(12. - bleed + INDENT * level as f32))
            .w(px(1.))
            .bg(rgba(LINE))
    })
}
fn tree_note(depth: usize, text: impl Into<SharedString>) -> Div {
    row()
        .relative()
        .w_full()
        .h(px(ROW))
        .flex_shrink_0()
        .pl(px(26. + INDENT * depth as f32))
        .text_size(px(12.))
        .text_color(rgb(FAINT))
        .children(guides(depth, 0.))
        .child(text.into())
}

impl Torque {
    fn toggle_dir(&mut self, path: String, cx: &mut Context<Self>) {
        if !self.files.expanded.remove(&path) {
            if !self.files.dirs.contains_key(&path) {
                self.files.loading.insert(path.clone());
                self.issue(json!({"op":"files","path":path}), cx);
            }
            self.files.expanded.insert(path);
        }
        cx.notify();
    }
    pub(super) fn open_file(&mut self, path: String, cx: &mut Context<Self>) {
        self.issue(json!({"op":"file","path":path}), cx);
        self.files.selected = path;
    }
    /// Rows the tree would draw with every expanded folder fully listed.
    fn visible_rows(&self, dir: &str) -> usize {
        self.files.dirs.get(dir).map_or(1, |entries| {
            entries.len().max(1)
                + entries
                    .iter()
                    .filter(|e| e.kind == "dir" && self.files.expanded.contains(&e.path))
                    .map(|e| self.visible_rows(&e.path))
                    .sum::<usize>()
        })
    }
    pub(super) fn file_panel(
        &self,
        width: f32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let typed = self.fields.get("fileFilter", cx);
        let filtering = !typed.trim().is_empty();
        // The field only re-renders on change, so the query follows it from here.
        if typed.trim() != self.files.query {
            cx.defer_in(w, |this, _, cx| {
                if this.fields.get("fileFilter", cx).trim() != this.files.query {
                    this.filter_files(cx)
                }
            });
        }
        let shown = reveal(
            "file-previewing",
            self.files.previewing && self.files.open.is_some(),
            280,
            w,
            cx,
        );
        let mut stage = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .relative()
            .overflow_hidden();
        if shown < 0.999 {
            stage = stage
                .child(layer(-28. * shown, 1. - shown).child(self.file_browser(filtering, w, cx)));
        }
        if shown > 0.001
            && let Some(content) = &self.files.open
        {
            stage = stage.child(
                layer(48. * (1. - shown), shown)
                    .occlude()
                    .child(self.file_preview(content, width, cx)),
            );
        }
        stage.into_any_element()
    }
    fn file_browser(&self, filtering: bool, w: &mut Window, cx: &mut Context<Self>) -> Div {
        let local = !self.workspace.cwd.is_empty();
        let name = self
            .project()
            .map(|p| p.title().to_owned())
            .unwrap_or_default();
        let toolbar = row()
            .h(px(32.))
            .flex_shrink_0()
            .pl(px(14.))
            .pr(px(6.))
            .gap(px(2.))
            .child(
                div()
                    .flex_1()
                    .truncate()
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(TEXT))
                    .child(name),
            )
            .child(
                mini("collapse-tree", "Collapse all", "chevrons-down-up").on_click(cx.listener(
                    |this, _, _, cx| {
                        this.files.expanded.clear();
                        cx.notify()
                    },
                )),
            )
            .when(local, |el| {
                el.child(
                    mini("reveal-tree", "Reveal in file manager", "external-link").on_click(
                        cx.listener(|this, _, _, cx| {
                            cx.reveal_path(std::path::Path::new(&this.workspace.cwd))
                        }),
                    ),
                )
            });
        let clearing = reveal("file-filter-clear", filtering, 160, w, cx);
        let filter = well()
            .mx(px(10.))
            .my(px(8.))
            .pl(px(11.))
            .flex_shrink_0()
            .child(glyph("search", 13.).text_color(rgb(MUTED)))
            .child(plain(self.fields.input("fileFilter")))
            .when(clearing > 0.001, |el| {
                el.child(
                    mini("clear-filter", "Clear filter", "x")
                        .opacity(clearing)
                        .on_click(cx.listener(|this, _, w, cx| {
                            this.fields.set("fileFilter", "", w, cx);
                            this.filter_files(cx)
                        })),
                )
            });
        let decor = Decor::new(self.git.data.as_ref());
        let mut list = col()
            .id("file-tree")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.files.scroll)
            .px(px(6.))
            .pb(px(20.));
        if filtering {
            let enter = appear("file-matches", 200, w, cx);
            list = list.child(rise(self.file_matches(&decor, cx), enter, 6.));
        } else {
            // A separate key lets the tree fade in when the first listing replaces the note.
            let listed = self.files.dirs.contains_key("");
            let enter = appear(
                if listed { "file-roots" } else { "file-waiting" },
                200,
                w,
                cx,
            );
            let mut left = LIMIT;
            let tree = self.branch("", 0, &decor, &mut left, w, cx);
            list = list.child(rise(tree, enter, 6.));
            let hidden = if left == 0 {
                self.visible_rows("").saturating_sub(LIMIT)
            } else {
                0
            };
            if hidden > 0 {
                list = list.child(more(hidden));
            }
        }
        col()
            .size_full()
            .when(!local, |el| {
                el.child(
                    col()
                        .p(px(14.))
                        .flex_shrink_0()
                        .child(self.checkout_prompt(cx)),
                )
                .child(rule())
            })
            .child(toolbar)
            .child(rule())
            .child(filter)
            .child(list)
    }
    fn branch(
        &self,
        dir: &str,
        depth: usize,
        decor: &Decor,
        left: &mut usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut list = col().w_full().flex_shrink_0();
        let Some(entries) = self.files.dirs.get(dir) else {
            return list.child(tree_note(depth, "Reading files…"));
        };
        if entries.is_empty() {
            return list.child(tree_note(
                depth,
                if dir.is_empty() {
                    "This project has no files yet."
                } else {
                    "Empty folder"
                },
            ));
        }
        for entry in entries {
            if *left == 0 {
                break;
            }
            *left -= 1;
            list = list.child(self.tree_row(entry, depth, decor, cx));
            if entry.kind != "dir" {
                continue;
            }
            let expanded = self.files.expanded.contains(&entry.path);
            let listed = self.files.dirs.contains_key(&entry.path);
            // The note and the listing are separate regions, so an arriving
            // listing unfolds while the note folds instead of replacing it.
            if expanded || self.files.loading.contains(&entry.path) {
                let waiting = reveal(
                    SharedString::from(format!("wait-{}", entry.path)),
                    expanded && !listed,
                    180,
                    w,
                    cx,
                );
                if waiting > 0.001 {
                    list = list.child(unfold(
                        SharedString::from(format!("waiting-{}", entry.path)),
                        waiting,
                        tree_note(depth + 1, "Loading…"),
                    ));
                }
            }
            let open = reveal(
                SharedString::from(format!("dir-{}", entry.path)),
                expanded && listed,
                220,
                w,
                cx,
            );
            if open > 0.001 {
                list = list.child(unfold(
                    SharedString::from(format!("under-{}", entry.path)),
                    open,
                    self.branch(&entry.path, depth + 1, decor, left, w, cx),
                ));
            }
        }
        list
    }
    fn tree_row(
        &self,
        entry: &FileEntry,
        depth: usize,
        decor: &Decor,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let dir = entry.kind == "dir";
        let open = dir && self.files.expanded.contains(&entry.path);
        let mark = decor.marks.get(entry.path.as_str()).copied();
        let lead = if dir {
            let folder =
                row().flex_shrink_0().child(
                    glyph(if open { "folder-open" } else { "folder" }, 14.)
                        .text_color(rgb(if open { TEXT } else { MUTED })),
                );
            row()
                .gap(px(4.))
                .flex_shrink_0()
                .child(
                    glyph(
                        if open {
                            "chevron-down"
                        } else {
                            "chevron-right"
                        },
                        12.,
                    )
                    .text_color(rgb(FAINT)),
                )
                .child(if self.files.loading.contains(&entry.path) {
                    pulse(
                        SharedString::from(format!("loading-{}", entry.path)),
                        folder,
                    )
                    .into_any_element()
                } else {
                    folder.into_any_element()
                })
        } else {
            row()
                .pl(px(16.))
                .flex_shrink_0()
                .child(glyph(file_icon(&entry.name), 14.).text_color(rgb(FAINT)))
        };
        let body = row()
            .flex_1()
            .gap(px(6.))
            .child(lead)
            .child(
                div()
                    .flex_1()
                    .truncate()
                    .when_some(mark, |el, mark| el.text_color(rgb(mark.color)))
                    .child(entry.name.clone()),
            )
            .when_some(mark, |el, mark| el.child(mark.badge()))
            .when(dir && decor.dirty.contains(entry.path.as_str()), |el| {
                el.child(
                    div()
                        .size(px(5.))
                        .mr(px(4.))
                        .rounded_full()
                        .flex_shrink_0()
                        .bg(rgb(MODIFIED)),
                )
            });
        if entry.kind == "other" {
            return row()
                .relative()
                .w_full()
                .h(px(ROW))
                .flex_shrink_0()
                .pl(px(6. + INDENT * depth as f32))
                .pr(px(6.))
                .text_size(px(12.))
                .text_color(rgb(FAINT))
                .opacity(0.55)
                .children(guides(depth, 0.))
                .child(body)
                .into_any_element();
        }
        let selected = !dir && entry.path == self.files.selected;
        let path = entry.path.clone();
        control(format!("tree-{}", entry.path), entry.name.clone())
            .w_full()
            .h(px(ROW))
            .pl(px(5. + INDENT * depth as f32))
            .pr(px(5.))
            .rounded(px(8.))
            .text_size(px(12.))
            .aria_selected(selected)
            .when(selected, |el| picked(el).text_color(rgb(FG)))
            .children(guides(depth, 1.))
            .child(body)
            .on_click(cx.listener(move |this, _, _, cx| {
                if dir {
                    this.toggle_dir(path.clone(), cx)
                } else {
                    this.open_file(path.clone(), cx)
                }
            }))
            .into_any_element()
    }
    fn file_matches(&self, decor: &Decor, cx: &mut Context<Self>) -> Div {
        let mut list = col().w_full().flex_shrink_0();
        let Some(matches) = &self.files.matches else {
            return list.child(tree_note(0, "Searching…"));
        };
        if matches.is_empty() {
            return list.child(tree_note(0, "No files match this filter"));
        }
        for (index, entry) in matches.iter().take(LIMIT).enumerate() {
            let (dir, name) = split_path(&entry.path);
            let mark = decor.marks.get(entry.path.as_str()).copied();
            let selected = entry.path == self.files.selected;
            let path = entry.path.clone();
            list = list.child(
                control(format!("match-{index}"), entry.path.clone())
                    .w_full()
                    .h(px(ROW))
                    .px(px(7.))
                    .gap(px(7.))
                    .rounded(px(8.))
                    .text_size(px(12.))
                    .aria_selected(selected)
                    .when(selected, |el| picked(el).text_color(rgb(FG)))
                    .child(glyph(file_icon(name), 14.).text_color(rgb(FAINT)))
                    .child(
                        div()
                            .flex_shrink_0()
                            .max_w(relative(0.62))
                            .truncate()
                            .when_some(mark, |el, mark| el.text_color(rgb(mark.color)))
                            .child(name.to_owned()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(11.))
                            .text_color(rgb(FAINT))
                            .child(dir.to_owned()),
                    )
                    .when_some(mark, |el, mark| el.child(mark.badge()))
                    .on_click(cx.listener(move |this, _, _, cx| this.open_file(path.clone(), cx))),
            );
        }
        if matches.len() > LIMIT {
            list = list.child(more(matches.len() - LIMIT));
        }
        list
    }
    fn file_preview(&self, content: &Content, width: f32, cx: &mut Context<Self>) -> Div {
        let (_, name) = split_path(&content.path);
        let path = content.path.clone();
        let note = |text: &'static str| dim(text).text_color(rgb(FAINT));
        let mut body = col()
            .id("file-preview")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .p(px(14.))
            .pb(px(28.))
            .gap(px(10.));
        if let Some(photo) = &content.image {
            body = body.child(self.image_tile("file-tile".into(), photo, width - 32., 560., cx));
        } else if let Some(text) = &content.text {
            if content.truncated {
                body = body.child(note("Large file · preview truncated"));
            }
            body = if text.is_empty() {
                body.child(note("Empty file"))
            } else {
                body.child(code("file-body".into(), text))
            };
        } else {
            body = body.child(note(
                "Binary file. Reveal it in the file manager to open it.",
            ));
        }
        col()
            .size_full()
            .child(
                row()
                    .h(px(40.))
                    .flex_shrink_0()
                    .px(px(6.))
                    .gap(px(6.))
                    .child(
                        icon_button("close-file", "Back to files", "arrow-left")
                            .size(px(28.))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.files.previewing = false;
                                cx.notify()
                            })),
                    )
                    .child(glyph(file_icon(name), 14.).text_color(rgb(FAINT)))
                    .child(
                        div()
                            .flex_1()
                            .truncate()
                            .font_family(MONO)
                            .text_size(px(11.5))
                            .text_color(rgb(TEXT))
                            .child(content.path.clone()),
                    )
                    // A Torque Script file runs from here, in the terminal.
                    .when_some(
                        content
                            .text
                            .clone()
                            .filter(|text| name.ends_with(".trs") && !text.trim().is_empty()),
                        |el, source| {
                            el.child(
                                button("run-file", "Run", "play")
                                    .h(px(28.))
                                    .text_color(rgb(ACCENT))
                                    .on_click(cx.listener(move |this, _, w, cx| {
                                        if !this.dock {
                                            this.toggle_dock(w, cx)
                                        }
                                        let device = this.console.device.clone();
                                        this.run_script(source.clone(), device, String::new(), cx)
                                    })),
                            )
                        },
                    )
                    .child(
                        icon_button("copy-path", "Copy path", "copy")
                            .size(px(28.))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(path.clone()));
                                this.notify("Path copied", false, cx)
                            })),
                    ),
            )
            .child(rule())
            .child(body)
    }
}

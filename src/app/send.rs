//! A send has two lifetimes: the draft is recoverable until `sent`, while
//! the on-screen transfer runs to completion even if storage was immediate.
use super::*;
use std::time::Instant;

pub(super) struct Submission {
    pub(super) key: String,
    pub(super) ticket: u64,
    draft: Draft,
    // Neither a steer nor a cross-project send adds a turn to the current log.
    pair: Option<Box<[Message; 2]>>,
}

pub(super) fn handoff(atoms: &[editor::Atom]) -> Option<(&editor::Atom, &str)> {
    atoms.iter().find_map(|atom| {
        let id = atom.id.strip_prefix("handoff:")?;
        Some((atom, id))
    })
}

impl Submission {
    pub(super) fn is_handoff(&self) -> bool {
        handoff(&self.draft.document.atoms).is_some()
    }
}

impl Draft {
    // Remove only the completed chip and its separator, not pasted lookalikes.
    // The original document (including the chip) stays intact until `sent`.
    fn feedback(&self, chip: &editor::Atom) -> String {
        let text = &self.document.text;
        let mut end = chip.range.end;
        if text[end..].starts_with(' ') && text[..chip.range.start].ends_with(char::is_whitespace) {
            end += 1;
        }
        let mut prompt = String::with_capacity(text.len() - (end - chip.range.start));
        prompt.push_str(&text[..chip.range.start]);
        prompt.push_str(&text[end..]);
        prompt
    }

    fn photos(&self) -> impl Iterator<Item = &Photo> {
        self.document
            .atoms
            .iter()
            .filter_map(|a| self.pictures.get(a.id.as_ref()))
    }
    /// Keep the newer draft last, including its atoms at their new byte offsets.
    fn followed_by(mut self, next: Draft) -> Self {
        if !next.document.text.is_empty() {
            self.document.text.push_str("\n\n");
            let shift = self.document.text.len();
            self.document.text.push_str(&next.document.text);
            self.document
                .atoms
                .extend(next.document.atoms.into_iter().map(|mut atom| {
                    atom.range = atom.range.start + shift..atom.range.end + shift;
                    atom
                }));
            self.pictures.extend(next.pictures);
        }
        self
    }
}

pub(super) struct Flight {
    rows: Rc<editor::LiftedRows>,
    destination: String,
    target: Rc<Cell<Bounds<Pixels>>>,
    steer: bool,
    start: Instant,
    scroll: Pixels,
    progress: f32,
}

impl Flight {
    const LAND: f32 = 0.88;

    // The lifted rows can still cross the empty field's placeholder at takeoff.
    pub(super) fn placeholder(&self) -> f32 {
        ((self.progress - 0.25) / 0.35).clamp(0., 1.)
    }

    fn blend(&self) -> f32 {
        ((self.progress - Self::LAND) / (1. - Self::LAND)).clamp(0., 1.)
    }

    // The actual message body sets the destination in prepaint. It can move
    // as the composer contracts, the log scrolls or an answer starts streaming.
    pub(super) fn land(&self, key: &str, body: Div) -> Div {
        if self.destination != key {
            return body;
        }
        let target = self.target.clone();
        body.relative()
            .when(!self.steer, |body| body.opacity(self.blend()))
            .child(
                canvas(move |bounds, _, _| target.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .size_full(),
            )
    }

    // The moving rows are paint only, above both the scroll clip and the
    // composer. Nothing can intercept a click or keystroke meant for the editor.
    fn overlay(&self, scroll: ScrollHandle) -> Div {
        let rows = self.rows.clone();
        let target = self.target.clone();
        let steer = self.steer;
        let travel = (self.progress / Self::LAND).min(1.);
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .opacity(1. - self.blend())
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, w, cx| {
                        let chat = scroll.bounds();
                        let body = target.get();
                        let mut at = body.origin;
                        if steer {
                            at.y = body.bottom();
                        }
                        // Aim at the final, not the partially scrolled, position.
                        at.y -= scroll.max_offset().y + scroll.offset().y;
                        at.y = at.y.max(chat.top());
                        let mask = Bounds::new(
                            chat.origin,
                            size(chat.size.width, bounds.bottom() - chat.top()),
                        );
                        w.with_content_mask(Some(ContentMask { bounds: mask }), |w| {
                            rows.paint(at, travel, w, cx)
                        });
                    },
                )
                .absolute()
                .size_full(),
            )
    }
}

impl Torque {
    fn optimistic_pair(&self, draft: &Draft, command: &mut Value) -> Box<[Message; 2]> {
        let author = self
            .workspace
            .identity
            .as_ref()
            .map(|i| i.login.clone())
            .or_else(|| std::env::var(if cfg!(windows) { "USERNAME" } else { "USER" }).ok())
            .unwrap_or_else(|| "You".to_owned());
        let at = chrono::Local::now().timestamp_millis();
        let message = |role: &str, state: &str, parts| Message {
            id: format!("outgoing-{}-{role}", self.sequence),
            role: role.into(),
            author: author.clone(),
            at,
            device_name: self.executor().name.clone(),
            sender_name: self.workspace.hardware.name.clone(),
            provider: self.composer.provider.clone(),
            model: self.composer.model.clone(),
            effort: command["effort"].as_str().unwrap_or_default().into(),
            fast: command["fast"].is_string(),
            state: state.into(),
            parts,
        };
        let mut parts = Vec::with_capacity(1 + draft.pictures.len());
        parts.push(Part {
            kind: "text".into(),
            text: draft.document.text.trim().into(),
            image: None,
            id: None,
            title: None,
        });
        // The image order comes from the document, not the attachment map.
        let mut images = Vec::with_capacity(draft.pictures.len());
        for photo in draft.photos() {
            images.push(photo.wire());
            parts.push(Part {
                kind: "image".into(),
                text: String::new(),
                image: Some(photo.clone()),
                id: None,
                title: None,
            });
        }
        let pair = Box::new([
            message("user", "done", parts),
            message("assistant", "running", Vec::new()),
        ]);
        command["images"] = Value::Array(images);
        pair
    }

    pub(super) fn launch_send(
        &mut self,
        mut command: Value,
        steer: bool,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Sending from a file returns to Chat without closing the tab or
        // discarding its buffer. The flight needs the message's live bounds.
        if self.file_visible() {
            self.select_file(None, w, cx);
        }
        let (document, rows) = self
            .composer
            .field
            .update(cx, |field, cx| field.lift(w, cx));
        let draft = Draft {
            document,
            pictures: std::mem::take(&mut self.composer.pictures),
        };
        let pair = if let Some((chip, project)) = handoff(&draft.document.atoms) {
            command["handoff"] = json!(project);
            command["thread"] = json!(self.workspace.thread);
            command["prompt"] = Value::String(draft.feedback(chip));
            command["images"] = Value::Array(draft.photos().map(Photo::wire).collect());
            self.composer.flight = None;
            None
        } else {
            command["prompt"] = Value::String(draft.document.text.clone());
            let pair = (!steer).then(|| self.optimistic_pair(&draft, &mut command));
            let destination = match &pair {
                Some(pair) => pair[0].id.clone(),
                None => self.message_key(self.messages.last().unwrap()).to_owned(),
            };
            self.composer.flight = Some(Flight {
                rows: Rc::new(rows),
                destination,
                target: Rc::default(),
                steer,
                start: Instant::now(),
                scroll: self.chat_scroll.offset().y,
                progress: 0.,
            });
            pair
        };
        self.popup = Popup::None;
        self.issue(command, cx);
        self.composer.submitted = Some(Submission {
            key: composer::draft_key(&self.workspace),
            ticket: self.sequence,
            draft,
            pair,
        });
        if self.fatal.is_some() {
            self.restore_send(w, cx);
        }
    }

    pub(super) fn restore_send(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some(send) = self.composer.submitted.take() else {
            return;
        };
        self.composer.flight = None;
        if send.key == composer::draft_key(&self.workspace) {
            let next = Draft {
                document: self.composer.field.read(cx).document(),
                pictures: std::mem::take(&mut self.composer.pictures),
            };
            let restored = send.draft.followed_by(next);
            self.composer.pictures = restored.pictures;
            self.composer
                .field
                .update(cx, |field, cx| field.set_document(restored.document, w, cx));
        } else {
            let target = self.composer.drafts.entry(send.key).or_default();
            *target = send.draft.followed_by(std::mem::take(target));
        }
    }

    pub(super) fn sent(&mut self, project: String, thread: String) {
        self.composer.submitted = None;
        if project == self.workspace.project
            && thread == self.workspace.thread
            && self.composer.flight.is_none()
        {
            self.chat_scroll.scroll_to_bottom();
        }
    }

    pub(super) fn pending_pair(&self) -> Option<&[Message; 2]> {
        let send = self.composer.submitted.as_ref()?;
        let pair = send.pair.as_deref()?;
        (send.key == composer::draft_key(&self.workspace)).then_some(pair)
    }

    pub(super) fn message_key<'a>(&'a self, msg: &'a Message) -> &'a str {
        self.composer.sent_keys.get(&msg.id).unwrap_or(&msg.id)
    }

    pub(super) fn receive_history(&mut self, messages: Vec<Message>) {
        // `begin` advances the head with both messages in one history event.
        // The following `message` events only update that answer in place.
        if let [.., user, agent] = messages.as_slice()
            && user.role == "user"
            && agent.role == "assistant"
            && self.messages.last().is_none_or(|last| last.id != agent.id)
            && let Some(pair) = self.pending_pair()
            && user
                .parts
                .first()
                .is_some_and(|p| p.text == pair[0].parts[0].text)
        {
            let [prompt, answer] = *self
                .composer
                .submitted
                .as_mut()
                .unwrap()
                .pair
                .take()
                .unwrap();
            self.composer.sent_keys.insert(user.id.clone(), prompt.id);
            self.composer.sent_keys.insert(agent.id.clone(), answer.id);
        }
        self.messages = messages;
        if self.composer.flight.is_none() {
            self.chat_scroll.scroll_to_bottom();
        }
    }

    pub(super) fn send_motion(&mut self, w: &mut Window, cx: &App) -> Option<Div> {
        let flight = self.composer.flight.as_mut()?;
        let t = flight.start.elapsed().as_secs_f32() / 0.34;
        if t >= 1. || cx.reduce_motion() {
            self.composer.flight = None;
            self.chat_scroll.scroll_to_bottom();
            return None;
        }
        w.request_animation_frame();
        // Soften the takeoff before the usual fast-out layout curve.
        flight.progress = eased(t * t.sqrt());
        let mut offset = self.chat_scroll.offset();
        offset.y =
            flight.scroll - (self.chat_scroll.max_offset().y + flight.scroll) * flight.progress;
        self.chat_scroll.set_offset(offset);
        Some(flight.overlay(self.chat_scroll.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::{AtomKind, Document, Draft};
    use crate::app::editor::Atom;

    fn draft(text: &str, chip: &str) -> Draft {
        let start = text.find(chip).unwrap();
        Draft {
            document: Document {
                text: text.into(),
                atoms: vec![Atom {
                    id: chip.to_owned().into(),
                    label: chip.to_owned().into(),
                    range: start..start + chip.len(),
                    kind: AtomKind::Chip {
                        icon: "file-text",
                        note: Default::default(),
                    },
                }],
            },
            ..Draft::default()
        }
    }

    #[test]
    fn only_the_destination_atom_is_removed_from_feedback() {
        let mut message = draft("请 @repo:Torque fix @repo:Torque", "@repo:Torque");
        assert!(super::handoff(&message.document.atoms).is_none());
        message.document.atoms[0].id = "handoff:local-one".into();
        let (chip, project) = super::handoff(&message.document.atoms).unwrap();
        assert_eq!(project, "local-one");
        assert_eq!(message.feedback(chip), "请 fix @repo:Torque");
        assert_eq!(message.document.text, "请 @repo:Torque fix @repo:Torque");
    }

    #[test]
    fn rejection_preserves_whitespace_and_atomic_spans() {
        let text = "  @file\n第二行  \n";
        let restored = draft(text, "@file").followed_by(Draft::default()).document;
        assert_eq!(restored.text, text);
        assert_eq!(restored.atoms[0].range, 2..7);
    }

    #[test]
    fn rejection_keeps_the_next_draft_and_shifts_its_chips_by_bytes() {
        let rejected = draft("é @first", "@first");
        let next = draft("next: @第二", "@第二");
        let restored = rejected.followed_by(next).document;
        assert_eq!(restored.text, "é @first\n\nnext: @第二");
        assert_eq!(restored.atoms.len(), 2);
        for atom in restored.atoms {
            assert_eq!(&restored.text[atom.range], atom.id.as_ref());
        }
    }
}

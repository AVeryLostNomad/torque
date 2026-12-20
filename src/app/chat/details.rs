use super::*;
use std::borrow::Cow;
use syntax::Code;

pub(super) struct Checklist<'a> {
    text: &'a str,
    done: usize,
    total: usize,
    blocked: usize,
    current: Option<&'a str>,
}

fn task(line: &str) -> Option<(&str, &str)> {
    let (status, text) = line.strip_prefix('[')?.split_once("] ")?;
    matches!(status, "pending" | "in_progress" | "done" | "blocked").then_some((status, text))
}

pub(super) fn checklist(text: &str) -> Option<Checklist<'_>> {
    let mut list = Checklist {
        text,
        done: 0,
        total: 0,
        blocked: 0,
        current: None,
    };
    for (status, item) in text.lines().filter_map(task) {
        list.total += 1;
        match status {
            "done" => list.done += 1,
            "blocked" => list.blocked += 1,
            "in_progress" if list.current.is_none() => list.current = Some(item),
            _ => {}
        }
    }
    (list.total != 0).then_some(list)
}

impl Checklist<'_> {
    pub(super) fn summary(&self) -> String {
        let mut summary = format!("{} of {} done", self.done, self.total);
        if self.blocked > 0 {
            summary.push_str(&format!(" · {} blocked", self.blocked));
        }
        if let Some(item) = self.current {
            summary.push_str(" · ");
            summary.push_str(item);
        }
        summary
    }

    pub(super) fn progress(&self) -> Div {
        div()
            .mx(px(11.))
            .mb(px(9.))
            .h(px(3.))
            .rounded_full()
            .bg(rgba(LINE))
            .child(
                div()
                    .h_full()
                    .w(relative(self.done as f32 / self.total as f32))
                    .rounded_full()
                    .bg(rgb(MINT)),
            )
    }

    pub(super) fn rows(&self) -> Div {
        let mut rows = col().gap(px(6.)).px(px(2.));
        for line in self.text.lines() {
            let Some((state, text)) = task(line) else {
                rows = rows.child(label(line.to_owned()).pl(px(22.)));
                continue;
            };
            let (icon, color) = match state {
                "done" => ("square-check", MINT),
                "in_progress" => ("circle-dot", ACCENT),
                "blocked" => ("circle-alert", AMBER),
                _ => ("square", FAINT),
            };
            rows = rows.child(
                row()
                    .items_start()
                    .gap(px(8.))
                    .child(glyph(icon, 14.).text_color(rgb(color)))
                    .child(
                        label(text.to_owned())
                            .flex_1()
                            .min_w_0()
                            .when(state == "done", |el| el.text_color(rgb(MUTED)))
                            .when(state == "blocked" || state == "in_progress", |el| {
                                el.text_color(rgb(color))
                            }),
                    ),
            );
        }
        rows
    }
}

/// What a shell tool was asked to run, whichever harness asked.
#[derive(Debug, PartialEq)]
pub(super) struct Shell {
    pub command: String,
    pub description: String,
    /// Small print: where it runs, its time limit, and whatever else was sent.
    pub notes: Vec<String>,
}

fn is_shell(program: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    matches!(
        name.strip_suffix(".exe").unwrap_or(name),
        "sh" | "bash" | "zsh" | "fish" | "dash" | "ksh" | "pwsh" | "powershell" | "cmd"
    )
}
fn runs_script(flag: &str) -> bool {
    matches!(
        flag,
        "-c" | "-lc" | "-ic" | "-lic" | "/c" | "/C" | "-Command" | "-command"
    )
}
fn quoted(arg: &str) -> Cow<'_, str> {
    let bare = |b: u8| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b);
    if !arg.is_empty() && arg.bytes().all(bare) {
        Cow::Borrowed(arg)
    } else {
        Cow::Owned(format!("'{}'", arg.replace('\'', "'\\''")))
    }
}
/// Codex and ACP agents send an argument list; `["bash", "-lc", "ls"]` is
/// how they spell `ls`.
fn argv(args: &[&str]) -> String {
    if let [shell, flag, script] = args
        && is_shell(shell)
        && runs_script(flag)
    {
        return (*script).to_owned();
    }
    let words: Vec<_> = args.iter().map(|arg| quoted(arg)).collect();
    words.join(" ")
}
/// The script inside a line such as `/bin/zsh -lc 'npm test'`, which is how
/// Codex reports a command it ran.
fn unwrapped(line: &str) -> Option<String> {
    let (shell, rest) = line.split_once(char::is_whitespace)?;
    let (flag, script) = rest.trim_start().split_once(char::is_whitespace)?;
    let script = script.trim();
    if !is_shell(shell) || !runs_script(flag) {
        return None;
    }
    if let Some(inner) = script.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        let plain = inner.replace("'\\''", "'");
        // Another quote inside means these were several words, not one.
        return (!inner.replace("'\\''", "").contains('\'')).then_some(plain);
    }
    if let Some(inner) = script.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut plain = String::with_capacity(inner.len());
        let mut chars = inner.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '"' => return None,
                '\\' if matches!(chars.peek(), Some('"' | '\\' | '$' | '`')) => {
                    plain.extend(chars.next())
                }
                _ => plain.push(c),
            }
        }
        return Some(plain);
    }
    (!script.contains(char::is_whitespace)).then(|| script.to_owned())
}

fn text_of<'a>(map: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| map.get(*key)?.as_str())
        .filter(|text| !text.trim().is_empty())
}

/// The command in a tool's input, under the names the harnesses use for it.
fn command_of(map: &serde_json::Map<String, Value>, tool: &str) -> Option<(&'static str, String)> {
    for key in ["command", "cmd"] {
        let command = match map.get(key) {
            Some(Value::String(line)) => line.clone(),
            Some(Value::Array(list)) => {
                argv(&list.iter().map(Value::as_str).collect::<Option<Vec<_>>>()?)
            }
            _ => continue,
        };
        // An editor tool's `command` is a verb, not a shell line.
        let verb = matches!(
            command.as_str(),
            "view" | "create" | "str_replace" | "insert" | "undo_edit"
        ) && (tool.contains("edit") || map.contains_key("path"));
        return (!verb && !command.trim().is_empty()).then_some((key, command));
    }
    // Torque's own tool calls its script `source`.
    let script = tool == "torque_action"
        || map
            .keys()
            .all(|key| matches!(key.as_str(), "source" | "background"));
    let source = map.get("source")?.as_str()?;
    (script && !source.trim().is_empty()).then(|| ("source", source.to_owned()))
}

/// Reads the input of a shell tool: Claude's `Bash`, Codex's command and
/// `shell`, ACP agents' terminal calls, Torque's `torque_action` and its
/// local shell. `None` for anything else, which is shown as it was sent.
pub(super) fn shell(name: &str, value: Option<&Value>, raw: &str) -> Option<Shell> {
    let tool = name.to_ascii_lowercase();
    let Some(value) = value else {
        // Codex reports the command line itself rather than an object.
        let line = raw.trim();
        let named = matches!(
            tool.as_str(),
            "command" | "bash" | "shell" | "exec_command" | "local_shell" | "torque_action"
        );
        return (named && !line.is_empty() && !line.starts_with(['{', '['])).then(|| Shell {
            command: unwrapped(line).unwrap_or_else(|| line.to_owned()),
            description: String::new(),
            notes: Vec::new(),
        });
    };
    let outer = value.as_object()?;
    // An ACP call carries what the tool was given inside it.
    let inner = ["rawInput", "input", "arguments", "args"]
        .iter()
        .find_map(|key| outer.get(*key)?.as_object())
        .filter(|inner| command_of(inner, &tool).is_some());
    let map = inner.unwrap_or(outer);
    let (key, command) = command_of(map, &tool)?;
    let why = ["description", "reason", "justification", "explanation"];
    let description = text_of(map, &why).or_else(|| text_of(outer, &why));
    let mut notes = Vec::new();
    let place = ["cwd", "workdir", "working_directory", "workingDirectory"];
    if let Some(cwd) = text_of(map, &place).or_else(|| text_of(outer, &place)) {
        notes.push(format!("in {cwd}"));
    }
    for (name, value) in map {
        let name = name.as_str();
        if name == key || why.contains(&name) || place.contains(&name) {
            continue;
        }
        match (name, value) {
            // Identifiers a harness tags its request with say nothing about it.
            (
                "threadId" | "turnId" | "itemId" | "toolCallId" | "callId" | "call_id" | "id"
                | "approvalId" | "sessionId",
                _,
            )
            | (_, Value::Null)
            | ("background" | "run_in_background", Value::Bool(false)) => {}
            ("background" | "run_in_background", Value::Bool(true)) => {
                notes.push("background".into())
            }
            ("stdin", Value::String(mode)) if mode == "closed" => {}
            ("timeout" | "timeout_ms", Value::Number(limit)) => {
                // Claude and Codex count milliseconds, Torque's shell seconds.
                let limit = limit.as_f64().unwrap_or_default();
                let seconds = if name == "timeout_ms" || limit >= 1000. {
                    limit / 1000.
                } else {
                    limit
                };
                notes.push(format!("timeout {seconds}s"));
            }
            (_, Value::String(text)) => notes.push(format!("{name} {}", short(text, 120))),
            (_, Value::Bool(_) | Value::Number(_)) => notes.push(format!("{name} {value}")),
            _ => notes.push(format!("{name} {}", short(&value.to_string(), 120))),
        }
    }
    Some(Shell {
        command,
        description: description.unwrap_or_default().trim().to_owned(),
        notes,
    })
}

fn mono() -> Div {
    div()
        .w_full()
        .font_family(MONO)
        .text_size(px(12.))
        .line_height(px(18.))
        .text_color(rgb(TEXT))
}
/// The box code sits in inside a tool card.
fn well(body: impl IntoElement) -> AnyElement {
    col()
        .w_full()
        .rounded(px(10.))
        .bg(rgba(0x00000059))
        .border_1()
        .border_color(rgba(LINE))
        .px(px(11.))
        .py(px(9.))
        .child(body)
        .into_any_element()
}

/// A shell call the way it reads best: the command, then why, then the rest.
fn command(source: AnyElement, call: &Shell, roots: &[String]) -> Div {
    let mut body = col().w_full().gap(px(5.)).child(
        mono()
            .text_size(px(12.5))
            .line_height(px(19.))
            .text_color(rgb(FG))
            .child(source),
    );
    if !call.description.is_empty() {
        body = body.child(
            div()
                .w_full()
                .text_size(px(12.))
                .line_height(px(17.))
                .text_color(rgb(MUTED))
                .child(Code::plain(&call.description, roots).styled()),
        );
    }
    if !call.notes.is_empty() {
        let mut notes = row().w_full().flex_wrap().gap_x(px(12.)).gap_y(px(1.));
        for note in &call.notes {
            notes = notes.child(
                div()
                    .min_w_0()
                    .font_family(MONO)
                    .text_size(px(10.5))
                    .line_height(px(15.))
                    .text_color(rgb(FAINT))
                    .child(Code::plain(note, roots).styled()),
            );
        }
        body = body.child(notes);
    }
    body
}

fn json_code(value: Option<&Value>, raw: &str, roots: &[String]) -> Code {
    match value.and_then(|v| serde_json::to_string_pretty(v).ok()) {
        Some(pretty) => Code::json(&pretty, roots),
        None => Code::plain(raw, roots),
    }
}

pub(super) fn request(
    app: &Torque,
    name: &str,
    key: &str,
    value: Option<&Value>,
    raw: &str,
    cx: &mut Context<Torque>,
) -> AnyElement {
    let roots = &app.workspace.roots;
    let id = format!("input-{key}");
    if let Some(args) = value
        && let Some(body) = edit(app, key, name, args, cx)
    {
        return scroll_code(format!("edit-{key}"), body);
    }
    if let Some(call) = shell(name, value, raw) {
        let source = app.linked_code(id, Code::shell(&call.command, roots), false, cx);
        return well(command(source, &call, roots));
    }
    well(mono().child(app.linked_code(id, json_code(value, raw, roots), false, cx)))
}

/// What an approval card is asking about. A request for a command reads as
/// the command, like the tool card it will become; Torque's own shell puts a
/// line about itself in front of the request.
pub(super) fn approval(key: &str, title: &str, detail: &str, roots: &[String]) -> Div {
    let id = format!("request-code-{key}");
    let text = detail.trim();
    if title == "Run a portable action?" {
        let call = Shell {
            command: text.to_owned(),
            description: String::new(),
            notes: Vec::new(),
        };
        return command(Code::shell(&call.command, roots).element(id), &call, roots);
    }
    let parse = |json: &str| serde_json::from_str::<Value>(json).ok();
    let (note, value) = if text.starts_with('{') {
        ("", parse(text))
    } else {
        match text.find("\n{") {
            Some(at) => (text[..at].trim_end(), parse(&text[at + 1..])),
            None => ("", None),
        }
    };
    let Some(value) = value else {
        return mono().child(Code::plain(&short(text, 18_000), roots).element(id));
    };
    let tool = title
        .trim_end_matches('?')
        .trim_start_matches("Allow ")
        .trim_start_matches("Run ");
    col()
        .w_full()
        .gap(px(8.))
        .when(!note.is_empty(), |el| {
            el.child(dim(note.to_owned()).line_height(px(17.)))
        })
        .child(match shell(tool, Some(&value), "") {
            Some(call) => command(Code::shell(&call.command, roots).element(id), &call, roots),
            None => mono().child(json_code(Some(&value), text, roots).element(id)),
        })
}

pub(super) fn output(
    app: &Torque,
    name: &str,
    key: &str,
    text: &str,
    cx: &mut Context<Torque>,
) -> AnyElement {
    let roots = &app.workspace.roots;
    if text.is_empty() {
        return dim("No output").into_any_element();
    }
    if name == "git_diff"
        || text.starts_with("diff --git ")
        || (text.starts_with("--- ") && text.contains("\n+++ "))
    {
        return scroll_code(format!("diff-{key}"), diff(text, roots));
    }
    let value = if text.trim_start().starts_with(['{', '[']) {
        serde_json::from_str::<Value>(text).ok()
    } else {
        None
    };
    // ACP can return the before/after blocks as a single structured result.
    if let Some(args) = &value
        && let Some(path) = args.get("path").and_then(Value::as_str)
        && let Some(before) = args.get("before").and_then(Value::as_str)
        && let Some(after) = args.get("after").and_then(Value::as_str)
    {
        return scroll_code(
            format!("diff-{key}"),
            replacement(
                col().child(path_line(app, format!("after-{key}"), path, cx)),
                before,
                after,
                roots,
            ),
        );
    }
    let code = json_code(value.as_ref(), text, roots);
    well(mono().child(app.linked_code(format!("code-{key}"), code, false, cx)))
}

fn scroll_code(id: String, content: Div) -> AnyElement {
    row()
        .id(SharedString::from(id))
        .w_full()
        .overflow_x_scroll()
        .restrict_scroll_to_axis()
        .items_start()
        .child(content.flex_shrink_0().min_w_full())
        .into_any_element()
}

fn lines(text: &str, color: u32, roots: &[String]) -> Div {
    let bg = match color {
        MINT => 0x68dda514,
        RED => 0xff839314,
        ACCENT => 0xad90ff18,
        _ => 0,
    };
    div()
        .font_family(MONO)
        .text_size(px(12.))
        .line_height(px(18.))
        .whitespace_nowrap()
        .flex_shrink_0()
        .px(px(6.))
        .text_color(rgb(color))
        .bg(rgba(bg))
        .child(Code::plain(text, roots).styled())
}

fn block(mut body: Div, text: &str, color: u32, roots: &[String]) -> Div {
    if !text.is_empty() {
        let sign = if color == RED { "- " } else { "+ " };
        let mut content = String::with_capacity(text.len() + sign.len());
        for line in text.lines() {
            if !content.is_empty() {
                content.push('\n');
            }
            content.push_str(sign);
            content.push_str(line);
        }
        body = body.child(lines(&content, color, roots));
    }
    body
}

fn replacement(body: Div, before: &str, after: &str, roots: &[String]) -> Div {
    block(block(body, before, RED, roots), after, MINT, roots)
}

fn path_line(app: &Torque, id: String, path: &str, cx: &mut Context<Torque>) -> Div {
    let code = Code::plain(path, &app.workspace.roots);
    mono()
        .px(px(6.))
        .bg(rgba(0xad90ff18))
        .text_color(rgb(ACCENT))
        .child(app.linked_code(id, code, false, cx))
}
// Only show removed text when it was actually supplied. An anchored edit
// describes a line range, not the previous contents of the file.
fn edit(
    app: &Torque,
    key: &str,
    name: &str,
    args: &Value,
    cx: &mut Context<Torque>,
) -> Option<Div> {
    let roots = &app.workspace.roots;
    if !matches!(name, "write" | "edit") {
        return None;
    }
    let path = args.get("path")?.as_str()?;
    let mut body = col().child(path_line(app, format!("before-{key}"), path, cx));
    if let Some(revision) = args.get("ifMatch").and_then(Value::as_str) {
        body = body.child(lines(&format!("Revision {revision}"), MUTED, roots));
    }
    if name == "write" {
        return Some(body.child(lines(args.get("content")?.as_str()?, TEXT, roots)));
    }
    for change in args.get("edits")?.as_array()? {
        if let Some(old) = change.get("oldText").and_then(Value::as_str) {
            body = replacement(body, old, change.get("newText")?.as_str()?, roots);
        } else {
            let start = change.get("start")?.as_str()?;
            let op = change
                .get("op")
                .and_then(Value::as_str)
                .unwrap_or("replace");
            let range = if let Some(end) = change.get("end").and_then(Value::as_str) {
                format!("{op} {start} → {end}")
            } else {
                format!("{op} {start}")
            };
            let tone = if op == "delete" { RED } else { ACCENT };
            body = body.child(lines(&range, tone, roots));
            if op != "delete" {
                body = block(body, change.get("text")?.as_str()?, MINT, roots);
            }
        }
    }
    Some(body)
}

// Reuse a single text element for adjacent lines with the same treatment.
fn diff(text: &str, roots: &[String]) -> Div {
    let mut body = col();
    let mut start = 0;
    let mut end = 0;
    let mut color = TEXT;
    let mut hunk = false;
    for line in text.split_inclusive('\n') {
        let next = if line.starts_with("@@") {
            hunk = true;
            ACCENT
        } else if line.starts_with("diff --git ")
            || line.starts_with("staged:")
            || line.starts_with("unstaged:")
        {
            hunk = false;
            ACCENT
        } else if hunk && line.starts_with('+') {
            MINT
        } else if hunk && line.starts_with('-') {
            RED
        } else if hunk {
            TEXT
        } else {
            MUTED
        };
        if color != next {
            if start != end {
                body = body.child(lines(&text[start..end - 1], color, roots));
            }
            start = end;
            color = next;
        }
        end += line.len();
    }
    body.child(lines(
        text[start..].strip_suffix('\n').unwrap_or(&text[start..]),
        color,
        roots,
    ))
}

#[cfg(test)]
mod tests {
    // Named one by one: the toolkit's glob would bring its own `#[test]` along.
    use super::{Shell, shell};
    use serde_json::Value;

    fn read(name: &str, input: &str) -> Option<Shell> {
        let value = serde_json::from_str::<Value>(input).ok();
        shell(name, value.as_ref(), input)
    }
    fn call(command: &str, description: &str, notes: &[&str]) -> Option<Shell> {
        Some(Shell {
            command: command.into(),
            description: description.into(),
            notes: notes.iter().map(|note| (*note).to_owned()).collect(),
        })
    }

    #[test]
    fn claude_bash_is_a_command_and_why() {
        assert_eq!(
            read(
                "Bash",
                r#"{"command":"mkdir scratch-tmp","description":"Create scratch-tmp directory"}"#
            ),
            call("mkdir scratch-tmp", "Create scratch-tmp directory", &[])
        );
        assert_eq!(
            read(
                "Bash",
                r#"{"command":"npm test","run_in_background":true,"timeout":120000}"#
            ),
            call("npm test", "", &["background", "timeout 120s"])
        );
    }

    #[test]
    fn codex_spells_commands_as_argument_lists_and_wrapped_lines() {
        assert_eq!(
            read(
                "shell",
                r#"{"command":["bash","-lc","ls -la | head"],"workdir":"/tmp/x","timeout_ms":5000}"#
            ),
            call("ls -la | head", "", &["in /tmp/x", "timeout 5s"])
        );
        assert_eq!(
            read(
                "exec_command",
                r#"{"cmd":["git","commit","-m","two words"]}"#
            ),
            call("git commit -m 'two words'", "", &[])
        );
        assert_eq!(
            read("Command", "/bin/zsh -lc 'echo '\\''hi'\\'' there'"),
            call("echo 'hi' there", "", &[])
        );
        assert_eq!(
            read("Command", "/bin/zsh -lc \"echo \\\"$HOME\\\"\""),
            call("echo \"$HOME\"", "", &[])
        );
        assert_eq!(read("Command", "cargo test"), call("cargo test", "", &[]));
        // Two quoted words are not one script.
        assert_eq!(
            read("Command", "bash -c 'a' 'b'"),
            call("bash -c 'a' 'b'", "", &[])
        );
    }

    #[test]
    fn acp_and_torque_shapes() {
        assert_eq!(
            read(
                "Run tests",
                r#"{"toolCallId":"t1","kind":"execute","rawInput":{"command":"cargo test","cwd":"/w"}}"#
            ),
            call("cargo test", "", &["in /w"])
        );
        assert_eq!(
            read(
                "torque_action",
                r#"{"source":"npm run build","background":false}"#
            ),
            call("npm run build", "", &[])
        );
        assert_eq!(
            read(
                "zsh",
                r#"{"cwd":"/w","command":"ls","background":false,"stdin":"closed","timeout":60}"#
            ),
            call("ls", "", &["in /w", "timeout 60s"])
        );
        // What no harness is known to send is still shown.
        assert_eq!(
            read("Bash", r#"{"command":"ls","sandbox":"off"}"#),
            call("ls", "", &["sandbox off"])
        );
    }

    #[test]
    fn other_tools_are_not_commands() {
        for (name, input) in [
            ("Read", r#"{"file_path":"/a/b.rs"}"#),
            ("str_replace_editor", r#"{"command":"view","path":"/a"}"#),
            ("fetch", r#"{"source":"https://example.com","depth":2}"#),
            ("Bash", r#"{"command":"  "}"#),
            ("Web search", "rust gpui"),
            ("Bash", "[1, 2]"),
        ] {
            assert_eq!(read(name, input), None, "{name}");
        }
    }
}

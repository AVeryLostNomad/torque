use std::ops::Range;

#[derive(Debug, PartialEq)]
pub(super) struct Token {
    pub range: Range<usize>,
    pub path: String,
    pub line: Option<u32>,
    pub directory: bool,
    pub trailing: bool,
}

fn suffix(text: &str) -> Option<(&str, u32)> {
    let (path, number) = text.rsplit_once(':')?;
    let number = number.parse().ok()?;
    (number > 0).then_some((path, number))
}

fn candidate(start: usize, word: &str) -> Option<Token> {
    let word = word.trim_end_matches(['.', ',', ';', ':', '!', '?', '…', '。', '，']);
    if word.is_empty() || word.len() > 1024 || word.contains("://") {
        return None;
    }
    let range = start..start + word.len();
    let folder = word.strip_prefix("@folder:");
    let word = folder
        .or_else(|| word.strip_prefix("@file:"))
        .unwrap_or(word);
    let (name, line) = if let Some((head, n)) = suffix(word) {
        let (name, line) = suffix(head).unwrap_or((head, n));
        (name, Some(line))
    } else if let Some((name, number)) = word.rsplit_once("#L")
        && let Ok(line @ 1..) = number.parse::<u32>()
    {
        (name, Some(line))
    } else {
        (word, None)
    };
    if name.starts_with(['/', '\\', '~']) || name.contains([':', '*', '?', '<', '>', '|']) {
        return None;
    }
    let directory = folder.is_some() || name.ends_with(['/', '\\']);
    let name = name.trim_end_matches(['/', '\\']);
    let mut path = String::with_capacity(name.len());
    for (n, part) in name.split(['/', '\\']).enumerate() {
        if part.is_empty() || part == "." || n == 0 && part == "%ROOT%" {
            continue;
        }
        if part == ".." || part.chars().any(char::is_control) {
            return None;
        }
        if !path.is_empty() {
            path.push('/');
        }
        path.push_str(part);
    }
    if path.is_empty() || !path.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(Token {
        range,
        path,
        line,
        directory,
        trailing: false,
    })
}

fn quote(c: char) -> Option<char> {
    match c {
        '\'' | '"' | '`' => Some(c),
        '‘' => Some('’'),
        '“' => Some('”'),
        _ => None,
    }
}

fn boundary(c: char) -> bool {
    c.is_whitespace() || "()[]{}<>,;|=\"'`‘’“”*".contains(c)
}

/// Offsets always refer to the exact text on screen. Prefer quoted names with
/// spaces, but retain the inner words as alternatives for e.g. `cat src/a`.
pub(super) fn scan(text: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() && out.len() < 2048 {
        let rest = &text[at..];
        let c = rest.chars().next().unwrap();
        // The destination of a Markdown link isn't visible. Hit-test the label
        // instead, leaving external URLs to TextView even if the label is a file.
        if c == '[' {
            let tail = &rest[..rest.floor_char_boundary(rest.len().min(1024))];
            if let Some((label, dest)) = tail.split_once("](")
                && !label[1..].contains(['\n', '['])
                && let Some((dest, _)) = dest.split_once(')')
                && !dest.contains('\n')
            {
                let visible = label[1..].trim_matches('`');
                if !visible.is_empty()
                    && let Some(mut token) = candidate(at, dest)
                {
                    let start = at + label.find(visible).unwrap();
                    token.range = start..start + visible.len();
                    out.push(token);
                }
                at += label.len() + 2 + dest.len() + 1;
                continue;
            }
        }
        if boundary(c) {
            at += c.len_utf8();
            if let Some(end) = quote(c) {
                let tail = &text[at..text.floor_char_boundary((at + 1025).min(text.len()))];
                if let Some((word, _)) = tail.split_once(end)
                    && word.contains(' ')
                    && !word.contains('\n')
                    && let Some(token) = candidate(at, word)
                {
                    out.push(token);
                }
            }
            continue;
        }
        // Do not offer fragments of URLs, including their query parameters.
        if rest.starts_with("http://")
            || rest.starts_with("https://")
            || rest.starts_with("file://")
        {
            at += rest.find(char::is_whitespace).unwrap_or(rest.len());
            continue;
        }
        // `find` and `ls -l` can end a line with an unquoted relative path.
        // Try the complete name first; only verified project files become links.
        if rest.starts_with("./") || rest.starts_with(".\\") {
            let tail = &rest[..rest.floor_char_boundary(rest.len().min(1025))];
            let line = tail.split(['\n', '\r']).next().unwrap().trim_end();
            if line.contains(' ')
                && !line.contains(" ./")
                && !line.contains(" .\\")
                && !line.chars().any(|c| quote(c).is_some())
                && let Some(mut token) = candidate(at, line)
            {
                token.trailing = true;
                out.push(token);
            }
        }
        let len = rest.find(boundary).unwrap_or(rest.len());
        if let Some(mut token) = candidate(at, &rest[..len]) {
            let tail = &text[token.range.end..];
            token.trailing =
                tail.is_empty() || tail.starts_with(['\n', '\r']) || tail.starts_with("   ");
            out.push(token);
        }
        at += len;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::scan;

    #[test]
    fn listing_keeps_a_relative_path_with_spaces_together() {
        let text = "-rw-r--r-- 1 501 20 37 Dec 10 12:34 ./src/scene view.ts\n./app.ts";
        let found = scan(text);
        let file = found
            .iter()
            .find(|t| t.path == "src/scene view.ts")
            .unwrap();
        assert_eq!(&text[file.range.clone()], "./src/scene view.ts");
        assert!(file.trailing);
        assert!(found.iter().any(|t| t.path == "app.ts"));
    }

    #[test]
    fn punctuation_and_line_numbers_stay_out_of_the_filename() {
        let text =
            "(src/app.rs:42:7), ‘Cargo.toml’. `src/horde/` \"./docs/valley.png\" src/main.rs:9:";
        let tokens = scan(text);
        let paths: Vec<_> = tokens
            .iter()
            .map(|t| (t.path.as_str(), t.line, t.directory))
            .collect();
        assert_eq!(
            paths,
            [
                ("src/app.rs", Some(42), false),
                ("Cargo.toml", None, false),
                ("src/horde", None, true),
                ("docs/valley.png", None, false),
                ("src/main.rs", Some(9), false)
            ]
        );
        assert_eq!(&text[tokens[0].range.clone()], "src/app.rs:42:7");
    }

    #[test]
    fn checkout_and_windows_spellings() {
        let text = r#"%ROOT%\src\app.rs:2 .\Cargo.toml "%ROOT%/new dir/a.txt""#;
        let found = scan(text);
        assert_eq!(found[0].path, "src/app.rs");
        assert_eq!(found[0].line, Some(2));
        assert_eq!(found[1].path, "Cargo.toml");
        assert_eq!(found[2].path, "new dir/a.txt");
        assert_eq!(&text[found[2].range.clone()], "%ROOT%/new dir/a.txt");
    }

    #[test]
    fn picked_file_and_folder_keep_their_display_ranges() {
        let text = "@file:src/tasks.ts:4, @folder:docs";
        let found = scan(text);
        assert_eq!(&text[found[0].range.clone()], "@file:src/tasks.ts:4");
        assert_eq!(found[0].path, "src/tasks.ts");
        assert_eq!(found[0].line, Some(4));
        assert_eq!(found[1].path, "docs");
        assert!(found[1].directory);
        assert!(scan("@file:../other.txt @folder:/private").is_empty());
    }

    #[test]
    fn local_markdown_links_use_the_label_and_destination_line() {
        let text = "See [`entry point`](./src/main.rs#L12) and [view](./docs/valley.png).";
        let hits = scan(text);
        let hit = hits.iter().find(|t| t.path == "src/main.rs").unwrap();
        assert_eq!(&text[hit.range.clone()], "entry point");
        assert_eq!(hit.line, Some(12));
        let image = hits.iter().find(|t| t.path == "docs/valley.png").unwrap();
        assert_eq!(&text[image.range.clone()], "view");
    }

    #[test]
    fn reject_foreign_roots_and_url_fragments() {
        assert!(scan("[Cargo.toml](https://example.org/docs)").is_empty());
        assert!(scan(r"../foo.rs /src/app.rs C:\other\file.rs \\host\src\file.rs https://site/?q=Cargo.toml").is_empty());
    }
}

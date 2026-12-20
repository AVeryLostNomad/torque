//! What the line in the terminal prompt means while it is typed: its words,
//! the command they belong to, which argument the caret is in, and what could
//! complete it. Nothing here touches the window or the engine, so every
//! keystroke is answered from what is already known.
use crate::app::fuzzy;
use crate::model::Suggestion;
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
    sync::LazyLock,
};

/// What an argument is, and so where its completions come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Path,
    Dir,
    /// The name of a program, as after `which`.
    Command,
    /// One of the command's own subcommands.
    Sub,
    /// A subcommand or a package.json script, as after `bun`.
    Run,
    /// A package.json script.
    Script,
    Branch,
    /// A Makefile target.
    Target,
}
impl Kind {
    fn named(name: &str) -> Option<Self> {
        Some(match name {
            "path" => Self::Path,
            "dir" => Self::Dir,
            "command" => Self::Command,
            "sub" => Self::Sub,
            "run" => Self::Run,
            "script" => Self::Script,
            "branch" => Self::Branch,
            "target" => Self::Target,
            _ => return None,
        })
    }
}
#[derive(Debug)]
pub struct Param {
    /// As the signature shows it: `<directory…>`, `[path…]`.
    pub label: String,
    pub kind: Kind,
    /// It takes every word that is left.
    pub rest: bool,
    pub optional: bool,
}
#[derive(Debug)]
pub struct Flag {
    pub names: Vec<&'static str>,
    /// The value it takes as its next word, if any.
    pub value: Option<(String, Kind)>,
    pub about: &'static str,
}
#[derive(Debug)]
pub struct Spec {
    pub name: &'static str,
    pub about: &'static str,
    /// How the signature writes its flags: `[-p]`, `[options]`; empty when it has none.
    pub options: &'static str,
    pub params: Vec<Param>,
    pub flags: Vec<Flag>,
    pub subs: Vec<Spec>,
    /// Torque Script provides it, the same on every system.
    pub script: bool,
}

/// The commands whose arguments the prompt can name. One line per command:
/// its signature, then what it does. Indented lines are its flags, `>` lines
/// its subcommands. `<name:kind>` says what an argument is.
const TABLE: &str = "\
# Torque Script
cd <directory:dir> — Change the working directory
pwd — Print the working directory
ls [-a] [path…:path] — List names, directories with a trailing /
  -a  Include names that start with a dot
  -l  Long listing with sizes and dates (runs natively)
echo [-n] <words…> — Print the words
  -n  Do not end with a line break
cat <file…:path> — Print files
write <file:path> <text> — Replace a file with the text and a line break
append <file:path> <text> — Add the text and a line break to a file
mkdir [-p] <directory…:dir> — Create directories
  -p  Create parent directories and accept ones that exist
touch <file…:path> — Create files or update their time
cp [-r] <source…:path> <target:path> — Copy files
  -r  Copy directories and what is in them
mv <source…:path> <target:path> — Move or rename
rm [-rf] <path…:path> — Remove files
  -r  Remove directories and what is in them
  -f  Ignore paths that do not exist and never ask
rmdir <directory…:dir> — Remove empty directories
which <name:command> — Print where a program is
sleep <seconds> — Wait
test <expression…> — Check a path or compare values
  -e  The path exists
  -f  It is a file
  -d  It is a directory
  -s  It is not empty
  -n  The text is not empty
  -z  The text is empty
env [NAME=value…] [command:command] — Print the environment, or run a command with variables set
true — Succeed
false — Fail
exit [status] — End the script
export <NAME=value…> — Set variables for the rest of the script
unset <NAME…> — Remove variables
dir [path…:path] — List names, as ls
type <file…:path> — Print files, as cat
copy <source…:path> <target:path> — Copy files, as cp
move <source…:path> <target:path> — Move or rename, as mv
ren <source:path> <target:path> — Rename, as mv
del <path…:path> — Remove files, as rm
erase <path…:path> — Remove files, as rm
md <directory…:dir> — Create directories with their parents, as mkdir -p
rd <directory…:dir> — Remove empty directories, as rmdir
cls — Clear the terminal
clear — Clear the terminal
where <name:command> — Print where a program is, as which
set <NAME=value> — Set a variable
if <condition…> — if CONDITION; then …; elif …; else …; fi
while <condition…> — while CONDITION; do …; done
until <condition…> — until CONDITION; do …; done
for <name> in <words…> — for NAME in WORDS; do …; done
break — Leave the nearest loop
continue — Start the loop's next pass
# Programs
grep [options] <pattern> [file…:path] — Print the lines that match a pattern
  -i  Ignore case
  -r  Search directories and what is in them
  -n  Show line numbers
  -v  Print the lines that do not match
  -l  Print only the names of files with a match
  -w  Match whole words
  -c  Count the matching lines
  -E  Use extended regular expressions
find [path…:dir] [expression…] — Search for files under a directory
  -name <pattern>  The name matches the wildcard pattern
  -iname <pattern>  The same, ignoring case
  -type <f|d|l>  Only files, directories or links
  -size <n[kMG]>  By size: +1M is larger than 1 MB
  -mtime <days>  By age: -7 is changed within a week
  -maxdepth <levels>  Go at most that deep
  -newer <file:path>  Changed after that file
  -exec <command:command>  Run a command on each; end it with {} \\;
  -delete  Delete what is found
  -print0  Separate the names with NUL
curl [options] <url…> — Transfer data from or to a URL
  -L, --location  Follow redirects
  -o, --output <file:path>  Write to a file
  -O, --remote-name  Save under the remote file's name
  -s, --silent  No progress or errors
  -f, --fail  Fail on an HTTP error
  -I, --head  Fetch the headers only
  -X, --request <method>  Use this HTTP method
  -H, --header <header>  Send a header
  -d, --data <data>  Send data in a POST
  -u, --user <user:password>  Authenticate
head [-n] [file…:path] — Print the first lines
  -n <lines>  That many lines
tail [options] [file…:path] — Print the last lines
  -n <lines>  That many lines
  -f  Keep printing as the file grows
git <command:sub> — Version control
> status [-s] — Show what changed
  -s, --short  One line per file
  -b, --branch  Show the branch too
> add [options] <path…:path> — Stage changes
  -A, --all  Stage every change
  -p, --patch  Choose hunks one by one
  -u, --update  Stage tracked files only
> commit [options] — Record the staged changes
  -m, --message <message>  Use this commit message
  -a, --all  Stage tracked files first
  --amend  Replace the last commit
  --no-edit  Keep its message
> checkout [-b] <branch:branch> [path…:path] — Switch branches or restore files
  -b <new-branch>  Create the branch and switch to it
> switch [-c] <branch:branch> — Switch branches
  -c, --create <new-branch>  Create the branch and switch to it
> branch [options] [name:branch] — List, create or delete branches
  -d, --delete  Delete a merged branch
  -D  Delete a branch even if it is not merged
  -m, --move  Rename a branch
  -a, --all  List remote branches too
> merge [options] <branch:branch> — Join another branch into this one
  --no-ff  Always create a merge commit
  --squash  Combine its commits without committing
  --abort  Give up the merge in progress
> rebase [options] <branch:branch> — Replay commits on top of another branch
  -i, --interactive  Edit the list of commits first
  --continue  Go on after resolving conflicts
  --abort  Return to where it started
> pull [options] — Fetch and integrate the remote branch
  --rebase  Rebase instead of merging
  --ff-only  Only fast-forward
> push [options] [remote] [branch:branch] — Send commits to a remote
  -u, --set-upstream  Track the remote branch
  --force-with-lease  Overwrite only if the remote has not moved
  --tags  Push tags too
> fetch [options] [remote] — Download from a remote
  --all  From every remote
  -p, --prune  Drop branches the remote deleted
> log [options] [path…:path] — Show the commit history
  --oneline  One line per commit
  -n <count>  Limit the number of commits
  --graph  Draw the branch graph
  -p, --patch  Show each commit's changes
> diff [options] [path…:path] — Show changes
  --staged  What is staged
  --stat  A summary per file
  --name-only  File names only
> show [commit] — Show a commit
> stash [command] — Set uncommitted changes aside
> restore [options] <path…:path> — Discard changes in files
  --staged  Unstage instead
> reset [options] [commit] — Move the branch, or unstage
  --hard  Discard every uncommitted change
  --soft  Keep the changes staged
> clone <url> [directory:dir] — Copy a repository
> init [directory:dir] — Create a repository
> remote [-v] — List remotes
  -v, --verbose  With their URLs
> tag [name] — List or create tags
> cherry-pick <commit…> — Apply commits from elsewhere
> revert <commit…> — Undo commits with new ones
> clean [options] — Remove untracked files
  -n, --dry-run  Show what would be removed
  -f, --force  Remove them
  -d  Directories too
> blame <file:path> — Show who last changed each line
> rm [options] <path…:path> — Remove files and stage the removal
  -r  Directories too
  --cached  Only stop tracking them
> mv <source:path> <target:path> — Move a file and stage it
> worktree <command> — Manage extra working trees
npm <command:sub> — Node package manager
> run <script:script> — Run a script from package.json
> install [options] [package…] — Install dependencies
  -D, --save-dev  Add to devDependencies
  -g, --global  Install for the whole device
> ci — Install exactly what the lockfile says
> test — Run the test script
> start — Run the start script
> uninstall <package…> — Remove a dependency
> update [package…] — Update dependencies
> init [-y] — Create a package.json
  -y, --yes  Accept every default
> exec <command> — Run a command from a package
> outdated — List dependencies with newer versions
> publish — Publish the package
pnpm <command:run> — Node package manager
> run <script:script> — Run a script from package.json
> install — Install dependencies
> add [-D] <package…> — Add a dependency
  -D, --save-dev  Add to devDependencies
> remove <package…> — Remove a dependency
> update [package…] — Update dependencies
> test — Run the test script
> exec <command> — Run a command from a package
> dlx <package> — Fetch a package and run it
yarn <command:run> — Node package manager
> run <script:script> — Run a script from package.json
> install — Install dependencies
> add [-D] <package…> — Add a dependency
  -D, --dev  Add to devDependencies
> remove <package…> — Remove a dependency
> upgrade [package…] — Update dependencies
> test — Run the test script
> dlx <package> — Fetch a package and run it
bun <command:run> — JavaScript runtime and package manager
> run <script:script> — Run a package.json script or a file
> install — Install dependencies
> add [-d] <package…> — Add a dependency
  -d, --dev  Add to devDependencies
> remove <package…> — Remove a dependency
> test [file…:path] — Run tests
> build <entry…:path> — Bundle files
> x <package> — Fetch a package and run it
> update [package…] — Update dependencies
> init — Create a project
cargo <command:sub> — Rust's build tool
> build [options] — Compile the package
  --release  With optimizations
  -p, --package <name>  Only this package
  --features <list>  Enable features
  --all-targets  Tests, examples and benches too
> run [options] [args…] — Build and run the program
  --release  With optimizations
  --bin <name>  This binary
> test [options] [filter] — Run the tests
  --release  With optimizations
  -p, --package <name>  Only this package
> check [options] — Check for errors without building
  --all-targets  Tests, examples and benches too
> clippy [options] — Lint the package
> fmt [--check] — Format the code
  --check  Only report what would change
> add <crate…> — Add a dependency
> remove <crate…> — Remove a dependency
> update — Update the lockfile
> clean — Remove the target directory
> doc [--open] — Build the documentation
  --open  And open it
> bench [filter] — Run the benchmarks
> new <path:dir> — Create a package
> init [path:dir] — Create a package in a directory
> install <crate> — Install a program
python [options] [script:path] [args…] — Run Python
  -m <module>  Run a module as a script
  -c <code>  Run the code
  -V, --version  Print the version
node [options] [script:path] [args…] — Run JavaScript
  -e, --eval <code>  Run the code
  -p, --print <code>  Run the code and print its value
  --watch  Run again when a file changes
  -v, --version  Print the version
docker <command:sub> — Containers
> ps [-a] — List containers
  -a, --all  Stopped ones too
> images — List images
> run [options] <image> [command…] — Start a container
  -d, --detach  In the background
  -it  With a terminal
  --rm  Remove it when it exits
  -p, --publish <host:container>  Publish a port
  -v, --volume <host:container>  Mount a folder
  -e, --env <NAME=value>  Set a variable
  --name <name>  Name the container
> build [options] <path:dir> — Build an image
  -t, --tag <name:tag>  Name the image
  -f, --file <Dockerfile:path>  Use this Dockerfile
> exec [-it] <container> <command…> — Run a command in a container
  -it  With a terminal
> stop <container…> — Stop containers
> rm [-f] <container…> — Remove containers
  -f, --force  Even when running
> rmi <image…> — Remove images
> logs [-f] <container> — Print a container's output
  -f, --follow  Keep printing
> pull <image> — Download an image
> push <image> — Upload an image
> compose <command> — Run a multi-container app
make [options] [target…:target] — Build targets from a Makefile
  -j <jobs>  Run that many jobs at once
  -n, --dry-run  Print the commands without running them
  -B, --always-make  Rebuild everything
  -C <directory:dir>  Change to a directory first
  -f <file:path>  Use this makefile
";

/// `<file…:path>` as its label and what it is.
fn param(token: &str) -> Param {
    let (open, close) = (&token[..1], &token[token.len() - 1..]);
    let inner = &token[1..token.len() - 1];
    // `<user:password>` is all label: only a known kind is cut off.
    let (name, kind) = inner
        .rsplit_once(':')
        .and_then(|(name, kind)| Some((name, Kind::named(kind)?)))
        .unwrap_or((inner, Kind::Text));
    Param {
        label: format!("{open}{name}{close}"),
        kind,
        rest: name.contains('…'),
        optional: open == "[",
    }
}
fn usage(line: &'static str, script: bool) -> Spec {
    let (usage, about) = line.split_once(" — ").unwrap_or((line, ""));
    let mut words = usage.split(' ');
    let mut spec = Spec {
        name: words.next().unwrap_or_default(),
        about,
        options: "",
        params: Vec::new(),
        flags: Vec::new(),
        subs: Vec::new(),
        script,
    };
    for token in words {
        if token.starts_with("[-") || token == "[options]" {
            spec.options = token;
        } else if token.starts_with(['<', '[']) {
            spec.params.push(param(token));
        }
    }
    spec
}
fn flag(line: &'static str) -> Flag {
    let (declared, about) = line.split_once("  ").unwrap_or((line, ""));
    let (names, value) = match declared.split_once(" <") {
        Some((names, _)) => (names, Some(param(&declared[names.len() + 1..]))),
        None => (declared, None),
    };
    Flag {
        names: names.split(", ").collect(),
        value: value.map(|value| (value.label, value.kind)),
        about: about.trim(),
    }
}
static SPECS: LazyLock<Vec<Spec>> = LazyLock::new(|| {
    let mut specs: Vec<Spec> = Vec::new();
    let (mut script, mut sub) = (false, false);
    for line in TABLE.lines() {
        if let Some(section) = line.strip_prefix("# ") {
            script = section == "Torque Script";
        } else if let Some(declared) = line.strip_prefix("  ") {
            let command = specs.last_mut().expect("a flag follows its command");
            let owner = if sub {
                command.subs.last_mut().expect("a subcommand")
            } else {
                command
            };
            owner.flags.push(flag(declared));
        } else if let Some(declared) = line.strip_prefix("> ") {
            let command = specs.last_mut().expect("a subcommand follows its command");
            command.subs.push(usage(declared, false));
            sub = true;
        } else {
            specs.push(usage(line, script));
            sub = false;
        }
    }
    specs
});

/// Every command the table knows, Torque Script's first.
pub fn specs() -> &'static [Spec] {
    &SPECS
}
/// The command a first word names: `git`, `/usr/bin/git` and `git.exe` alike.
pub fn spec(word: &str) -> Option<&'static Spec> {
    let name = word.rsplit(['/', '\\']).next().unwrap_or(word);
    let name = name
        .strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name);
    let name = match name {
        "python3" | "py" => "python",
        "nodejs" => "node",
        "gmake" => "make",
        "bunx" => "bun",
        other => other,
    };
    specs().iter().find(|spec| spec.name == name)
}

/// The line up to the caret, as the command the caret is in.
#[derive(Debug, PartialEq)]
pub struct Parsed {
    /// The words before the caret's own, the command's name first. What only
    /// leads up to a command (`sudo`, `NAME=value`, `if`) is left out.
    pub words: Vec<String>,
    /// Where the caret's word stands in the line as typed, quotes included.
    pub span: Range<usize>,
    /// What that word says, without its quotes.
    pub typed: String,
    /// It follows `>` or `<`: a file, whatever the command.
    pub redirect: bool,
    /// A quote before the caret is still open.
    pub open: bool,
}
/// Words that only lead up to the command that follows them.
const LEADS: [&str; 14] = [
    "sudo", "env", "time", "nohup", "command", "exec", "if", "while", "until", "then", "do",
    "else", "elif", "!",
];
fn assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}
/// Reads `line` up to `caret`. `None` when there is nothing to complete
/// there: the caret is inside a word, or in a comment.
pub fn parse(line: &str, caret: usize) -> Option<Parsed> {
    let after = line.get(caret..)?.chars().next();
    if after.is_some_and(|c| !c.is_whitespace() && !matches!(c, '|' | '&' | ';' | ')')) {
        return None;
    }
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut start: Option<usize> = None;
    let mut quote: Option<char> = None;
    // The next word is where output goes or input comes from.
    let (mut redirect, mut previous) = (false, ' ');
    let mut chars = line[..caret].char_indices().peekable();
    macro_rules! end_word {
        () => {
            if start.take().is_some() {
                let finished = std::mem::take(&mut word);
                if !std::mem::take(&mut redirect) {
                    words.push(finished);
                }
            }
        };
    }
    while let Some((at, c)) = chars.next() {
        match quote {
            Some('\'') if c == '\'' => quote = None,
            Some('"') if c == '"' => quote = None,
            Some('"') if c == '\\' => match chars.peek() {
                Some(&(_, next)) if matches!(next, '"' | '$' | '\\' | '`') => {
                    word.push(next);
                    chars.next();
                }
                _ => word.push(c),
            },
            Some(_) => word.push(c),
            None => match c {
                '\'' | '"' => {
                    start.get_or_insert(at);
                    quote = Some(c);
                }
                '\\' => {
                    start.get_or_insert(at);
                    match chars.peek() {
                        // What Torque Script lets a backslash escape; any other one is kept.
                        Some(&(_, next)) if " \t'\"$#;&|<>()`*?[~\\".contains(next) => {
                            word.push(next);
                            chars.next();
                        }
                        _ => word.push(c),
                    }
                }
                '#' if start.is_none() => return None,
                // `2>&1`: the stream it names is no word of the command.
                '&' if previous == '>' => {
                    start.get_or_insert(at);
                    word.push(c);
                }
                '|' | '&' | ';' | '\n' | '(' | ')' => {
                    end_word!();
                    words.clear();
                    redirect = false;
                }
                '>' | '<' => {
                    if !word.is_empty() && word.bytes().all(|b| b.is_ascii_digit()) {
                        word.clear();
                        start = None;
                    }
                    end_word!();
                    redirect = true;
                }
                c if c.is_whitespace() => end_word!(),
                c => {
                    start.get_or_insert(at);
                    word.push(c);
                }
            },
        }
        previous = c;
    }
    let leads = words
        .iter()
        .take_while(|word| assignment(word) || LEADS.contains(&word.as_str()))
        .count();
    words.drain(..leads);
    Some(Parsed {
        words,
        span: start.unwrap_or(caret)..caret,
        typed: word,
        redirect,
        open: quote.is_some(),
    })
}

/// Which part of a command the caret's word is.
#[derive(Debug, Clone, Copy)]
pub enum Slot {
    /// One of its flags.
    Flags,
    /// The value of the flag before it.
    Value(&'static Flag),
    /// An argument: its place in `Spec::params`.
    Param(usize),
    /// A word past the end of the signature.
    Extra,
}
/// Where the caret is in a command the table knows.
#[derive(Debug)]
pub struct Place {
    /// The command in force: `git checkout`, not `git`, once the subcommand is typed.
    pub spec: &'static Spec,
    /// Its name as typed so far: `git checkout`.
    pub path: Vec<&'static str>,
    pub slot: Slot,
    /// Words after the command's name that are complete: flags, values and arguments.
    pub given: usize,
}
impl Place {
    pub fn kind(&self) -> Kind {
        match self.slot {
            Slot::Param(index) => self.spec.params[index].kind,
            Slot::Value(flag) => flag.value.as_ref().map_or(Kind::Text, |(_, kind)| *kind),
            Slot::Flags | Slot::Extra => Kind::Text,
        }
    }
    /// The signature piece by piece, with the one being typed marked.
    pub fn signature(&self) -> Vec<(&'static str, bool)> {
        let mut pieces: Vec<(&'static str, bool)> =
            self.path.iter().map(|name| (*name, false)).collect();
        if !self.spec.options.is_empty() {
            let current = matches!(self.slot, Slot::Flags | Slot::Value(_));
            pieces.push((self.spec.options, current));
        }
        for (index, param) in self.spec.params.iter().enumerate() {
            let current = matches!(self.slot, Slot::Param(at) if at == index);
            pieces.push((param.label.as_str(), current));
        }
        pieces
    }
    /// One line about what is being typed: the flag's value, else the command.
    pub fn about(&self) -> &'static str {
        match self.slot {
            Slot::Value(flag) => flag.about,
            _ => self.spec.about,
        }
    }
}
/// Finds the caret's place from the words before it (`words[0]` names the
/// command) and the word it is in. `None` for a command the table lacks.
pub fn place(words: &[String], typed: &str) -> Option<Place> {
    let mut spec = spec(words.first()?)?;
    let mut path = vec![spec.name];
    let (mut filled, mut given) = (0, 0);
    let mut pending: Option<&'static Flag> = None;
    // After `--` every word is an argument, whatever it starts with.
    let mut literal = false;
    for word in &words[1..] {
        given += 1;
        if pending.take().is_some() {
            continue;
        }
        if !literal && word == "--" {
            literal = true;
            continue;
        }
        if !literal && word.len() > 1 && word.starts_with('-') {
            pending = spec
                .flags
                .iter()
                .find(|flag| flag.value.is_some() && flag.names.contains(&word.as_str()));
            continue;
        }
        let kind = argument(spec, filled).map(|index| spec.params[index].kind);
        if matches!(kind, Some(Kind::Sub | Kind::Run))
            && let Some(sub) = spec.subs.iter().find(|sub| sub.name == word)
        {
            spec = sub;
            path.push(sub.name);
            (filled, given) = (0, 0);
            continue;
        }
        filled += 1;
    }
    let slot = if let Some(flag) = pending {
        Slot::Value(flag)
    } else if !literal && typed.starts_with('-') {
        Slot::Flags
    } else {
        argument(spec, filled).map_or(Slot::Extra, Slot::Param)
    };
    Some(Place {
        spec,
        path,
        slot,
        given,
    })
}
/// The parameter the argument after `filled` others is: past the end, the
/// last one when the command takes any number of words.
fn argument(spec: &Spec, filled: usize) -> Option<usize> {
    let count = spec.params.len();
    if filled < count {
        Some(filled)
    } else {
        (count > 0 && spec.params.iter().any(|param| param.rest)).then(|| count - 1)
    }
}

/// Whether `line` reads as a whole command, worth asking what it will do:
/// one line with its quotes closed that does not stop at an operator, a flag
/// still waiting for its value or a command still waiting for its first
/// word. `known` says whether a first word is something this device can run.
pub fn whole(line: &str, known: impl Fn(&str, bool) -> bool) -> bool {
    let text = line.trim_end();
    if text.trim_start().len() < 2 || text.len() > 400 || text.contains('\n') {
        return false;
    }
    if text.ends_with(['|', '&', ';', '\\', '<', '>', '(']) {
        return false;
    }
    let Some(mut parsed) = parse(text, text.len()) else {
        return false;
    };
    if parsed.open || parsed.redirect || matches!(parsed.typed.as_str(), "-" | "--") {
        return false;
    }
    parsed.words.push(std::mem::take(&mut parsed.typed));
    let command = parsed.words[0].as_str();
    if !known(command, parsed.words.len() > 1) {
        return false;
    }
    match place(&parsed.words, "") {
        Some(place) => match place.slot {
            Slot::Value(_) => false,
            Slot::Param(index) => place.given > 0 || place.spec.params[index].optional,
            Slot::Flags | Slot::Extra => true,
        },
        None => true,
    }
}

/// Whether a line may spell out a credential. Such a line is never sent to a
/// model unasked.
pub fn guarded(line: &str) -> bool {
    const MARKS: [&str; 9] = [
        "password",
        "passwd",
        "secret",
        "token",
        "apikey",
        "api_key",
        "api-key",
        "bearer ",
        "authorization",
    ];
    let line = line.to_ascii_lowercase();
    MARKS.iter().any(|mark| line.contains(mark))
}

/// What a row of the popover is, which decides its icon and what taking it does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemKind {
    /// A command Torque Script provides.
    Script,
    Program,
    /// A line run before: taking it replaces the whole prompt.
    History,
    /// A saved script: taking it replaces the whole prompt with its source.
    Saved,
    Flag,
    Sub,
    Folder,
    File,
    /// A package.json script.
    Task,
    Branch,
    Target,
}
impl ItemKind {
    pub fn whole(self) -> bool {
        matches!(self, Self::History | Self::Saved)
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub kind: ItemKind,
    pub label: String,
    /// What replaces the caret's word, or the prompt for a `whole` kind.
    pub insert: String,
    pub detail: String,
}
/// The most rows the popover holds; it shows a few and scrolls to the rest.
pub const LIMIT: usize = 40;

/// How names are held against what is typed: the ones that start with it
/// first, then the ones it loosely spells.
struct Matcher<'a> {
    typed: &'a str,
    query: Option<fuzzy::Query>,
}
impl<'a> Matcher<'a> {
    fn new(typed: &'a str) -> Self {
        Self {
            typed,
            // One letter is in half of all names: loose matches start at two.
            query: (typed.chars().count() >= 2).then(|| fuzzy::query(typed)),
        }
    }
    /// 0 with no score for a name that starts with what is typed, 1 with how
    /// loose the match is otherwise, `None` for no match.
    fn rank(&self, name: &str) -> Option<(u8, f32)> {
        let (typed, bytes) = (self.typed.as_bytes(), name.as_bytes());
        if bytes.len() >= typed.len() && bytes[..typed.len()].eq_ignore_ascii_case(typed) {
            return Some((0, 0.));
        }
        let query = self.query.as_ref()?;
        // Scoring allocates: only names holding every typed letter in order get that far.
        let mut wanted = typed.iter().map(u8::to_ascii_lowercase).peekable();
        for byte in bytes {
            if wanted.peek() == Some(&byte.to_ascii_lowercase()) {
                wanted.next();
            }
        }
        if wanted.peek().is_some() {
            return None;
        }
        query.score(name).map(|score| (1, score))
    }
}

/// What the prompt can offer without asking anyone.
pub struct Sources<'a> {
    /// Lines run from the prompt, oldest first.
    pub history: &'a [String],
    /// Saved scripts: title, then source.
    pub saved: Vec<(&'a str, &'a str)>,
    /// Torque Script's commands and the programs on PATH, as the engine
    /// listed them. Empty before it has, and for a line that runs elsewhere:
    /// then the table stands in.
    pub programs: &'a [Suggestion],
}

/// Completions for the first word of a command: commands by name, saved
/// scripts by title and lines run before. The ones that start with what is
/// typed come first, the most used and then the shortest ahead.
pub fn commands(typed: &str, before: &str, sources: &Sources) -> Vec<Item> {
    let matcher = Matcher::new(typed);
    let mut uses: HashMap<&str, usize> = HashMap::new();
    for line in sources.history {
        if let Some(first) = line.split_whitespace().next() {
            *uses.entry(first).or_default() += 1;
        }
    }
    // What a row is sorted by: prefix or loose, how often it was used, how
    // loose, then names by length (Torque Script's own first) and lines by
    // how lately they ran.
    type Order = (u8, usize, f32, bool, usize);
    let mut found: Vec<(Order, Item)> = Vec::new();
    let add = |name: &str, kind: ItemKind, detail: &str, found: &mut Vec<(Order, Item)>| {
        if let Some((tier, score)) = matcher.rank(name) {
            let used = uses.get(name).copied().unwrap_or(0);
            let length = 2 * name.len() + usize::from(kind != ItemKind::Script);
            found.push((
                (tier, usize::MAX - used, score, false, length),
                Item {
                    kind,
                    label: name.to_owned(),
                    insert: name.to_owned(),
                    detail: detail.to_owned(),
                },
            ));
        }
    };
    if sources.programs.is_empty() {
        for spec in specs() {
            let kind = if spec.script {
                ItemKind::Script
            } else {
                ItemKind::Program
            };
            add(spec.name, kind, spec.about, &mut found);
        }
    } else {
        // A built-in is also a program on PATH: the first listing of a name stands.
        let mut seen: HashSet<&str> = HashSet::new();
        for program in sources.programs {
            if !seen.insert(program.name.as_str()) {
                continue;
            }
            let kind = if program.detail.is_empty() {
                ItemKind::Program
            } else {
                ItemKind::Script
            };
            let about = spec(&program.name).map_or("", |spec| spec.about);
            add(&program.name, kind, about, &mut found);
        }
    }
    for (title, source) in &sources.saved {
        if let Some((tier, score)) = matcher.rank(title) {
            found.push((
                (tier, usize::MAX, score, false, 2 * title.len() + 1),
                Item {
                    kind: ItemKind::Saved,
                    label: (*title).to_owned(),
                    insert: (*source).to_owned(),
                    detail: "saved script".to_owned(),
                },
            ));
        }
    }
    let mut ran: HashMap<&str, usize> = HashMap::new();
    for line in sources.history {
        *ran.entry(line.as_str()).or_default() += 1;
    }
    for (latest, item) in lines(before, sources.history).into_iter().enumerate() {
        let used = ran.get(item.label.as_str()).copied().unwrap_or(1);
        found.push(((0, usize::MAX - used, 0., true, latest), item));
    }
    found.sort_by(|(a, x), (b, y)| {
        (a.0, a.1)
            .cmp(&(b.0, b.1))
            .then(a.2.total_cmp(&b.2))
            .then((a.3, a.4).cmp(&(b.3, b.4)))
            .then_with(|| x.label.cmp(&y.label))
    });
    found.truncate(LIMIT);
    found.into_iter().map(|(_, item)| item).collect()
}

/// Lines run before that begin with everything typed so far, the latest
/// first. They complete the whole prompt, so they are offered only when what
/// is typed is one line.
pub fn lines(before: &str, history: &[String]) -> Vec<Item> {
    let mut found: Vec<Item> = Vec::new();
    if before.trim().is_empty() || before.contains('\n') {
        return found;
    }
    for line in history.iter().rev() {
        if line.len() > before.len()
            && line.starts_with(before)
            && !line.contains('\n')
            && found.iter().all(|item| item.label != *line)
        {
            found.push(Item {
                kind: ItemKind::History,
                label: line.clone(),
                insert: line.clone(),
                detail: "history".to_owned(),
            });
            if found.len() == 3 {
                break;
            }
        }
    }
    found
}

/// The flags of `spec` that start with what is typed.
pub fn flags(spec: &Spec, typed: &str) -> Vec<Item> {
    spec.flags
        .iter()
        .filter_map(|flag| {
            // `--me` takes the long spelling, `-` the first one listed.
            let name = flag.names.iter().find(|name| name.starts_with(typed))?;
            let mut label = flag.names.join(", ");
            if let Some((value, _)) = &flag.value {
                label.push(' ');
                label.push_str(value);
            }
            Some(Item {
                kind: ItemKind::Flag,
                label,
                insert: (*name).to_owned(),
                detail: flag.about.to_owned(),
            })
        })
        .collect()
}

/// The subcommands of `spec` that match what is typed, in the table's order.
pub fn subs(spec: &Spec, typed: &str) -> Vec<Item> {
    let matcher = Matcher::new(typed);
    let mut found: Vec<(u8, Item)> = spec
        .subs
        .iter()
        .filter_map(|sub| {
            let (tier, _) = matcher.rank(sub.name)?;
            Some((
                tier,
                Item {
                    kind: ItemKind::Sub,
                    label: sub.name.to_owned(),
                    insert: sub.name.to_owned(),
                    detail: sub.about.to_owned(),
                },
            ))
        })
        .collect();
    found.sort_by_key(|(tier, _)| *tier);
    found.into_iter().map(|(_, item)| item).collect()
}

/// A typed path as the folder to list and the start of a name in it:
/// `src/ap` is `src/` and `ap`.
pub fn split_path(typed: &str) -> (&str, &str) {
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    match typed.rfind(separators) {
        Some(at) => typed.split_at(at + 1),
        None if typed == "~" => (typed, ""),
        None => ("", typed),
    }
}
/// Whether a word is written as a path rather than a name.
pub fn pathlike(typed: &str) -> bool {
    typed.starts_with(['.', '~', '/'])
        || typed.contains('/')
        || cfg!(windows) && typed.contains('\\')
}

/// Rows from a list the engine sent, narrowed to what is typed. `kind` is
/// what the rows are; for files, `File` shows everything and `Folder` only
/// folders, and a name starting with a dot shows once a dot is typed.
pub fn listed(kind: ItemKind, entries: &[Suggestion], typed: &str) -> Vec<Item> {
    let matcher = Matcher::new(typed);
    let files = matches!(kind, ItemKind::File | ItemKind::Folder);
    let mut found: Vec<(u8, Item)> = Vec::new();
    for entry in entries {
        let folder = entry.name.ends_with('/');
        if files
            && (kind == ItemKind::Folder && !folder
                || entry.name.starts_with('.') && !typed.starts_with('.'))
        {
            continue;
        }
        let Some((tier, _)) = matcher.rank(&entry.name) else {
            continue;
        };
        let insert = if entry.text.is_empty() {
            &entry.name
        } else {
            &entry.text
        };
        found.push((
            tier,
            Item {
                kind: match (files, folder) {
                    (true, true) => ItemKind::Folder,
                    (true, false) => ItemKind::File,
                    _ => kind,
                },
                label: entry.name.clone(),
                insert: insert.clone(),
                detail: entry.detail.clone(),
            },
        ));
    }
    found.sort_by_key(|(tier, _)| *tier);
    found.truncate(LIMIT);
    found.into_iter().map(|(_, item)| item).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at_end(line: &str) -> Parsed {
        parse(line, line.len()).expect("a place to complete")
    }
    fn words(line: &str) -> Vec<String> {
        at_end(line).words
    }
    fn placed(line: &str) -> Place {
        let parsed = at_end(line);
        place(&parsed.words, &parsed.typed).expect("a known command")
    }
    fn current(line: &str) -> Vec<&'static str> {
        placed(line)
            .signature()
            .into_iter()
            .filter_map(|(piece, current)| current.then_some(piece))
            .collect()
    }
    fn signature(line: &str) -> String {
        let pieces = placed(line).signature();
        let pieces: Vec<&str> = pieces.iter().map(|(piece, _)| *piece).collect();
        pieces.join(" ")
    }
    fn entries(names: &[&str]) -> Vec<Suggestion> {
        names
            .iter()
            .map(|name| Suggestion {
                name: (*name).to_owned(),
                ..Default::default()
            })
            .collect()
    }
    fn labels(items: &[Item]) -> Vec<&str> {
        items.iter().map(|item| item.label.as_str()).collect()
    }

    #[test]
    fn a_line_is_read_as_words_up_to_the_caret() {
        let parsed = at_end("git commit -m \"fix the bug\" src/ma");
        assert_eq!(parsed.words, ["git", "commit", "-m", "fix the bug"]);
        assert_eq!(parsed.typed, "src/ma");
        assert_eq!(
            &"git commit -m \"fix the bug\" src/ma"[parsed.span],
            "src/ma"
        );
        // After a space the caret's word is empty and stands at the caret.
        let parsed = at_end("mkdir ");
        assert_eq!(
            (parsed.words, parsed.typed, parsed.span),
            (vec!["mkdir".to_owned()], String::new(), 6..6)
        );
        // The first word is itself the word being typed.
        assert_eq!(
            (at_end("mkd").words.len(), at_end("mkd").typed.as_str()),
            (0, "mkd")
        );
    }

    #[test]
    fn quotes_and_escapes_make_one_word() {
        let line = "cat 'my notes'/\"to do\".txt and\\ more";
        assert_eq!(
            words(&format!("{line} ")),
            ["cat", "my notes/to do.txt", "and more"]
        );
        // An open quote is the caret's word so far, quote included in its span.
        let parsed = at_end("cat \"my fi");
        assert_eq!(
            (parsed.typed.as_str(), parsed.span.clone(), parsed.open),
            ("my fi", 4..10, true)
        );
        // A backslash that escapes nothing is a Windows path's separator.
        assert_eq!(at_end("type src\\app").typed, "src\\app");
        assert_eq!(at_end("echo \"a \\\"b\\\" \\n").typed, "a \"b\" \\n");
    }

    #[test]
    fn the_command_is_the_one_the_caret_is_in() {
        assert_eq!(words("cat a.txt | grep -i "), ["grep", "-i"]);
        assert_eq!(words("cd src && ls "), ["ls"]);
        assert_eq!(words("echo one; echo $(git "), ["git"]);
        assert_eq!(words("echo a\nrm "), ["rm"]);
        // What leads up to a command is not the command.
        assert_eq!(words("NODE_ENV=test DEBUG=1 bun "), ["bun"]);
        assert_eq!(words("sudo env A=1 rm -r "), ["rm", "-r"]);
        assert_eq!(words("if ! git diff "), ["git", "diff"]);
        assert!(at_end("sudo ").words.is_empty());
        // Only up to the caret, and only where a word ends.
        let line = "git st | wc -l";
        assert_eq!(parse(line, 6).unwrap().typed, "st");
        assert!(parse(line, 5).is_none());
        assert!(parse("ls # list th", 12).is_none());
        assert!(parse("ls", 9).is_none());
    }

    #[test]
    fn a_redirection_takes_a_file_and_is_no_argument() {
        let parsed = at_end("ls src > out");
        assert!(parsed.redirect && parsed.typed == "out");
        assert_eq!(parsed.words, ["ls", "src"]);
        assert_eq!(
            words("bun test 2> err.log >> all.log 2>&1 --watch "),
            ["bun", "test", "--watch"]
        );
        assert!(!at_end("bun test 2>&1 ").redirect);
    }

    #[test]
    fn the_argument_being_typed_is_marked_in_the_signature() {
        assert_eq!(signature("mkdir "), "mkdir [-p] <directory…>");
        assert_eq!(current("mkdir "), ["<directory…>"]);
        assert_eq!(current("mkdir -p one tw"), ["<directory…>"]);
        assert_eq!(current("mkdir -"), ["[-p]"]);
        assert_eq!(current("write notes.txt "), ["<text>"]);
        // Any number of sources, then the target is the last word.
        assert_eq!(current("cp a.txt "), ["<target>"]);
        assert_eq!(current("cp a.txt b.txt c"), ["<target>"]);
        assert!(current("pwd extra").is_empty());
        assert_eq!(placed("cd ").kind(), Kind::Dir);
        assert_eq!(placed("cat ").kind(), Kind::Path);
        // After `--` a dash starts an argument, not a flag.
        assert_eq!(current("rm -- -old"), ["<path…>"]);
        assert_eq!(current("rm -"), ["[-rf]"]);
    }

    #[test]
    fn a_subcommand_brings_its_own_signature() {
        assert_eq!(current("git "), ["<command>"]);
        assert_eq!(placed("git ").kind(), Kind::Sub);
        assert_eq!(
            signature("git checkout "),
            "git checkout [-b] <branch> [path…]"
        );
        assert_eq!(placed("git checkout ").kind(), Kind::Branch);
        assert_eq!(placed("git checkout main ").kind(), Kind::Path);
        assert_eq!(placed("git switch ").kind(), Kind::Branch);
        assert_eq!(placed("npm run ").kind(), Kind::Script);
        assert_eq!(placed("bun ").kind(), Kind::Run);
        assert_eq!(placed("bun run ").kind(), Kind::Script);
        // A script named after no subcommand is an argument of `bun` itself.
        assert_eq!(placed("bun dev ").path, ["bun"]);
        assert_eq!(placed("make ").kind(), Kind::Target);
        assert_eq!(placed("/usr/bin/git status ").path, ["git", "status"]);
        assert_eq!(placed("python3 ").kind(), Kind::Path);
    }

    #[test]
    fn a_flag_that_takes_a_value_owns_the_next_word() {
        let place = placed("git commit -m ");
        assert!(matches!(place.slot, Slot::Value(flag) if flag.about == "Use this commit message"));
        assert_eq!(place.about(), "Use this commit message");
        assert_eq!(current("git commit -m "), ["[options]"]);
        // Its value is not the branch.
        assert_eq!(placed("git checkout -b topic ").kind(), Kind::Branch);
        assert_eq!(placed("curl -o ").kind(), Kind::Path);
        assert_eq!(placed("make -C ").kind(), Kind::Dir);
        assert_eq!(current("curl -o out.html "), ["<url…>"]);
    }

    #[test]
    fn every_torque_script_command_has_a_signature() {
        for name in [
            "cd", "pwd", "ls", "echo", "cat", "write", "append", "mkdir", "touch", "cp", "mv",
            "rm", "rmdir", "which", "sleep", "test", "env", "true", "false", "exit", "export",
            "unset", "dir", "type", "copy", "move", "ren", "del", "erase", "md", "rd", "cls",
            "clear", "where", "set",
        ] {
            let spec = spec(name).unwrap_or_else(|| panic!("{name} is missing"));
            assert!(spec.script && !spec.about.is_empty(), "{name}");
        }
        for name in [
            "grep", "find", "curl", "git", "npm", "pnpm", "yarn", "bun", "cargo", "python", "node",
            "docker", "make",
        ] {
            assert!(spec(name).is_some_and(|spec| !spec.script), "{name}");
        }
        // The table is written by hand: every label keeps its brackets, every flag its dash.
        fn check(spec: &Spec) {
            for param in &spec.params {
                let closed = param.label.ends_with(['>', ']']) && !param.label.contains(':');
                assert!(closed, "{} {}", spec.name, param.label);
            }
            for flag in &spec.flags {
                assert!(
                    flag.names.iter().all(|name| name.starts_with('-')),
                    "{}",
                    spec.name
                );
                assert!(!flag.about.is_empty(), "{} {:?}", spec.name, flag.names);
            }
            spec.subs.iter().for_each(check);
        }
        specs().iter().for_each(check);
    }

    #[test]
    fn commands_that_start_with_what_is_typed_come_first() {
        let programs = entries(&["mkdirs", "make", "mkdir", "mkfifo", "smked", "mkdocs-build"]);
        let history = [
            "mkfifo pipe".to_owned(),
            "mkfifo other".to_owned(),
            "ls".to_owned(),
        ];
        let sources = Sources {
            history: &history,
            saved: vec![("Make docs", "bun run docs"), ("mkd helper", "echo hi")],
            programs: &programs,
        };
        let found = commands("mkd", "mkd", &sources);
        // Prefixes by length, then the loose `smked`; `make` and `mkfifo` do not spell mkd.
        assert_eq!(
            labels(&found),
            ["mkdir", "mkdirs", "mkd helper", "mkdocs-build", "smked"]
        );
        assert_eq!(found[2].insert, "echo hi");
        // The command run most leads, and the lines it was run with follow it.
        let found = commands("mk", "mk", &sources);
        assert_eq!(
            labels(&found)[..3],
            ["mkfifo", "mkfifo other", "mkfifo pipe"]
        );
        assert_eq!(found[1].kind, ItemKind::History);
        // One letter matches by prefix only.
        assert_eq!(labels(&commands("s", "s", &sources)), ["smked"]);
    }

    #[test]
    fn a_name_is_offered_once_and_the_table_stands_in_for_path() {
        let mut programs = entries(&["ls", "ls", "lsof"]);
        programs[0].detail = "Torque Script".to_owned();
        let sources = Sources {
            history: &[],
            saved: Vec::new(),
            programs: &programs,
        };
        let found = commands("ls", "ls", &sources);
        assert_eq!(labels(&found), ["ls", "lsof"]);
        assert_eq!(found[0].kind, ItemKind::Script);
        assert_eq!(found[0].detail, "List names, directories with a trailing /");
        // Nothing listed: the line runs elsewhere, or the engine has not answered yet.
        let remote = Sources {
            history: &[],
            saved: Vec::new(),
            programs: &[],
        };
        assert_eq!(labels(&commands("mkd", "mkd", &remote)), ["mkdir"]);
        assert_eq!(labels(&commands("gi", "gi", &remote)), ["git"]);
    }

    #[test]
    fn history_completes_the_whole_line() {
        let history = [
            "git status".to_owned(),
            "git checkout main".to_owned(),
            "git status".to_owned(),
            "git stash".to_owned(),
        ];
        assert_eq!(
            labels(&lines("git st", &history)),
            ["git stash", "git status"]
        );
        assert!(lines("git status", &history).is_empty());
        assert!(lines("  ", &history).is_empty());
    }

    #[test]
    fn flags_and_subcommands_narrow_as_they_are_typed() {
        let commit = &spec("git").unwrap().subs[2];
        assert_eq!(commit.name, "commit");
        let found = flags(commit, "--");
        assert_eq!(
            labels(&found),
            [
                "-m, --message <message>",
                "-a, --all",
                "--amend",
                "--no-edit"
            ]
        );
        assert_eq!(found[0].insert, "--message");
        assert_eq!(flags(commit, "-")[0].insert, "-m");
        assert_eq!(labels(&flags(commit, "--am")), ["--amend"]);
        let git = spec("git").unwrap();
        // The ones that start with it, then the ones that only hold it.
        assert_eq!(
            labels(&subs(git, "ch"))[..3],
            ["checkout", "cherry-pick", "switch"]
        );
        assert_eq!(subs(git, "")[0].label, "status");
    }

    #[test]
    fn files_narrow_to_the_name_typed_and_hide_dot_files() {
        let mut found = entries(&[
            ".env",
            ".git/",
            "README.md",
            "src/",
            "scripts/",
            "my notes.txt",
        ]);
        found[5].text = "'my notes.txt'".to_owned();
        assert_eq!(
            labels(&listed(ItemKind::File, &found, "")),
            ["README.md", "src/", "scripts/", "my notes.txt"]
        );
        assert_eq!(labels(&listed(ItemKind::File, &found, "RE")), ["README.md"]);
        assert_eq!(labels(&listed(ItemKind::File, &found, "re")), ["README.md"]);
        assert_eq!(
            labels(&listed(ItemKind::File, &found, ".")),
            [".env", ".git/"]
        );
        assert_eq!(
            labels(&listed(ItemKind::Folder, &found, "s")),
            ["src/", "scripts/"]
        );
        let notes = listed(ItemKind::File, &found, "my");
        assert_eq!(
            (notes[0].insert.as_str(), notes[0].kind),
            ("'my notes.txt'", ItemKind::File)
        );
        assert_eq!(
            listed(ItemKind::File, &found, "sr")[0].kind,
            ItemKind::Folder
        );
        assert_eq!(split_path("src/ap"), ("src/", "ap"));
        assert_eq!(split_path("../"), ("../", ""));
        assert_eq!(split_path("RE"), ("", "RE"));
        assert_eq!(split_path("~"), ("~", ""));
        assert!(pathlike("./run") && pathlike("a/b") && !pathlike("run"));
    }

    #[test]
    fn only_a_whole_command_is_worth_explaining() {
        let known = |name: &str, _: bool| spec(name).is_some();
        for line in [
            "ls",
            "git status",
            "mkdir -p build/out",
            "rm -rf dist",
            "cat a | grep b",
            "git commit -m 'x'",
        ] {
            assert!(whole(line, known), "{line}");
        }
        for line in [
            "g",
            "mkdi",
            "mkdir",
            "mkdir ",
            "git",
            "git checkout",
            "git commit -m",
            "cat a |",
            "echo 'open",
            "ls >",
            "rm -",
            "a\nb",
            "ls && ",
        ] {
            assert!(!whole(line, known), "{line}");
        }
        // A program the table lacks is whole once the device knows it.
        assert!(whole("rg TODO src", |name, _| name == "rg"));
        assert!(!whole("rgx TODO", |name, _| name == "rg"));
        // A line that may spell out a credential stays on this device.
        assert!(guarded(
            "curl -H 'Authorization: Bearer abc' https://example.com"
        ));
        assert!(guarded("export GITHUB_TOKEN=ghp_x") && guarded("mysql --password=x"));
        assert!(!guarded("git push origin main"));
    }
}

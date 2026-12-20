/** One paragraph for agent system prompts. */
export const guide = `Torque Script is the command language of torque_action, Executable Blocks and .trs files: write ordinary shell lines and Torque runs them on whichever device executes them (bash, PowerShell or cmd). Portable everywhere: NAME=value and $NAME, "double" and 'single' quotes, $(command), $((N * 2 + 1)) integer arithmetic, pipes, redirections (> >> 2> 2>&1 &> < /dev/null), && || ; and newlines (a failure stops the script unless ||, ! or a condition handles it; a false [ test ] && … only skips), NAME=value program, ~, wildcards and {a,b} {1..5} lists in unquoted words, / or \\ in relative paths. Control flow is portable too: if/elif/else/fi, while, until, for NAME in WORDS, for ((i = 0; i < N; i++)), break, continue, with [ ] or [[ ]] tests (-e -f -d -s -n -z = != -eq -lt …). Variables never split into words; for x in $(command) loops over output lines. %ROOT% is the worktree root (else the checkout root, else the working directory) on every OS: write %ROOT%/src, not an absolute path, above all in anything the user sees. Built-ins behave the same everywhere: cd pwd ls echo cat write append mkdir touch cp mv rm rmdir which sleep test env true false exit, plus the Windows names dir type copy move ren del md rd cls where set. Example:
for f in %ROOT%/src/*.ts; do
  if [ -s "$f" ]; then echo "$f" >> list.txt; fi
done
git log --oneline | head -5 || echo "no commits yet"
Other syntax (functions, case, here-docs, background &, PowerShell cmdlets, batch %VAR%) is not an error: the whole script runs unchanged in the device's native shell, which Torque names, so only such scripts depend on the OS. A first line #!python3, #!bash, #!pwsh or #!node picks the interpreter. To hand the user something runnable, reply with a fenced code block tagged torque-script: Torque renders it as an Executable Block with a run button and a device selector, so prefer it over prose instructions or bash blocks for commands the user should run.`

/** The body of the built-in `torque-script` skill. */
export const skill = `# Torque Script

Torque Script is the command language Torque runs: in the \`torque_action\` tool, in Executable Blocks in chat, in saved actions and in \`.trs\` files. It looks like everyday shell. Torque translates the portable part to bash on macOS and Linux and to PowerShell or cmd on Windows, so one script runs on every device. Whatever is outside the portable part still runs: Torque hands the unchanged script to a native shell on that device.

## When to use it

- Running anything in the workspace: builds, tests, servers, git, file changes. Pass the script as \`source\` to \`torque_action\`.
- Giving the user something to run. Reply with a fenced block tagged \`torque-script\` (or \`trs\`). Torque renders it as an Executable Block with a run button and a device selector. Prefer it over prose instructions or \`bash\` blocks for commands the user should run.

\`\`\`torque-script
bun install
bun test
\`\`\`

- Keeping commands in the repository: save them as \`name.trs\` and run \`torque-engine run name.trs\`.

Stay inside the portable part when the script may run on another operating system. Use native syntax (a function, a \`case\`, a cmdlet) only when you know which system will run it.

Write \`%ROOT%\` for the project folder instead of an absolute path, above all in anything the user will read or run: the same block then works in their worktree, on their device.

## Portable syntax

One command per line. \`#\` starts a comment between words. A trailing \`\\\` continues the line.

- \`program arg "two words"\`: Run a program found on PATH. Arguments arrive exactly as written.
- \`./scripts/build\` or \`.\\scripts\\build\`: A name with a path separator runs that file, relative to the working directory.
- \`NAME=value\`, \`export NAME=value\`: Set an environment variable for the rest of the script. \`unset NAME\` removes it.
- \`NAME=value program\`: Set a variable for that one program. \`env NAME=value program\` is the same.
- \`$NAME\`, \`\${NAME}\`: The variable's value as one word. It is never split or matched against files. An unset variable is an error.
- \`$HOME\`, \`$PWD\`, \`~\`, \`~/path\`: Home and current directory. \`~\` expands only at the start of an unquoted word.
- \`'text'\`: Literal text.
- \`"text $NAME $(cmd)"\`: Text with expansions. \`\\"\` and \`\\$\` are literal. Quotes may span lines.
- \`$(command)\`: The command's output, without trailing line breaks. May be a pipeline. A failing command stops the script.
- \`$((N * 2 + 1))\`: 64-bit integer arithmetic: \`+ - * / % **\`, unary minus, parentheses, and \`< <= > >= == !=\` giving 1 or 0. Variables are \`N\` or \`$N\`; unset means 0.
- \`a && b\`, \`a ; b\`, newline: Run \`b\` after \`a\`. If \`a\` fails, the script stops with its status.
- \`[ -f x ] && b\`: A test before \`&&\` is a question, not a failure: when it is false, \`b\` is skipped and the script goes on. The same holds for \`test\`, \`[[ … ]]\`, \`which name\` and anything starting with \`!\`. To ask a program instead, use \`if program; then …; fi\`.
- \`a || b\`: Run \`b\` only if \`a\` failed. The failure is then handled.
- \`a | b | c\`: Pipe output to the next program. The status is the last program's; an earlier program that fails also fails the script, unless it only stopped because its reader finished (\`git log | head -5\`).
- \`> file\`, \`>> file\`: Write or append standard output.
- \`2> file\`, \`2>&1\`, \`&> file\`: Redirect standard error: to a file, into standard output, or both to a file.
- \`< file\`: Read standard input from a file.
- \`/dev/null\` or \`NUL\`: The null device, on every system.
- \`*.ts\`, \`file?.txt\`, \`[a-c]*\`: Unquoted wildcards match files, sorted. With no match the word stays as written. Quoted text never matches. Names starting with \`.\` need a pattern starting with \`.\`.
- \`{a,b}\`, \`{1..3}\`: Unquoted lists expand to several words: \`src/{app,lib}\`.
- \`src\\app\\main.rs\`, \`..\\x\`: An unquoted relative path may use either separator. Quoted text and drive paths (\`C:\\dir\`) are left alone.
- \`%ROOT%\`: The root folder of the worktree the script runs in; in a plain checkout, the root of the checkout; outside git, the working directory. It is an absolute path with the system's own separators, fixed when the script starts. Use it anywhere in a word: \`cd %ROOT%\`, \`%ROOT%/src\`, \`%ROOT%\\src\`, \`"%ROOT%/my file"\`, \`> %ROOT%/out.log\`. A path with spaces stays one word. Only single quotes keep it literal.
- \`$1\` … \`$9\`: Script arguments (see Files).

Backslash escapes a space, quote, \`$\`, \`#\`, \`;\`, \`&\`, \`|\`, \`<\`, \`>\`, parenthesis or backtick outside quotes, and \`*\`, \`?\`, \`[\` or \`~\` at the start of a word (\`\\*.ts\`). Any other backslash is kept, so Windows paths work; quote text such as regular expressions.

## Control flow

\`if\`, \`while\`, \`until\` and \`for\` are part of the portable language, on one line with \`;\` or over several lines, nested as deeply as needed.

\`\`\`torque-script
if [ -f package.json ]; then
  bun install
elif [ -f Cargo.toml ]; then
  cargo fetch
else
  echo "nothing to install"
fi

for f in src/*.ts lib/{a,b}.ts; do
  [ -s "$f" ] || continue
  echo "checking $f"
done

i=0
while [ $i -lt 3 ]; do
  i=$((i + 1))
done

until [ -f %ROOT%/ready ]; do sleep 0.5; done
for ((n = 0; n < 10; n += 2)); do echo $n; done
\`\`\`

- A condition is any command or pipeline, or several separated by \`;\`: its exit status decides (the last one's, for several). \`! command\` inverts it. \`while true\` loops until \`break\`.
- Tests: \`[ … ]\`, \`test …\` and \`[[ … ]]\`, with \`-e\` exists, \`-f\` file, \`-d\` directory, \`-s\` not empty, \`-n\` text is not empty, \`-z\` text is empty, \`a = b\`, \`a != b\`, and integers with \`-eq -ne -lt -le -gt -ge\`. \`[[ a && b || c ]]\` combines tests; \`&&\` binds tighter there. Patterns (\`[[ $f == *.ts ]]\`) and \`=~\` are not portable.
- \`for NAME in WORDS\` takes each word once: literal words, quoted text, \`"$VAR"\` (one item, never split), wildcards and \`{a,b}\` / \`{1..5}\` lists. An unquoted \`$(command)\` standing alone gives one item per non-empty line of its output; \`"$(command)"\` is a single item. The variable is exported like any other.
- \`for ((init; test; step))\` counts with the arithmetic of \`$(( ))\`: \`i = 0\`, \`i < N\`, \`i++\`, \`i--\`, \`i += 2\`. Each part may be empty.
- \`break\` leaves the nearest loop and \`continue\` starts its next pass. \`exit N\` ends the script from anywhere.
- A failing condition never ends the script: that is what conditions are for. A failing command inside a body does end it, exactly as on the top level, unless \`||\`, \`!\` or a condition around it handles the failure: \`for f in *; do check "$f"; done || echo "a check failed"\` stops at the first failing check and prints the message.
- \`> file\` and \`>> file\` after \`fi\` or \`done\` collect everything the block prints. Piping a block (\`done | sort\`) or reading into it (\`done < file\`, \`while read\`) is not portable.

## Built-in commands

These do the same thing on every system and need no external program.

- \`cd dir\`, \`pwd\`: Change or print the working directory.
- \`ls [-a] [path…]\`: Names, one per line, sorted, directories with a trailing \`/\`. \`-a\` includes dot files.
- \`echo [-n] words…\`: Print the words joined by spaces. \`-n\` omits the line break.
- \`cat file…\`: Print files. In a pipe with no files it copies its input.
- \`write file text\`, \`append file text\`: Replace or extend a file with the text and a line break.
- \`mkdir [-p] dir…\`: Create directories; \`-p\` creates parents and accepts existing ones.
- \`touch file…\`: Create files or update their time.
- \`cp [-r] source… target\`, \`mv source… target\`: Copy or move. Several sources need a directory target.
- \`rm [-r] [-f] path…\`, \`rmdir dir…\`: Remove files; \`-r\` removes directories, \`-f\` ignores missing paths. \`rmdir\` removes empty directories.
- \`which name\`: Print where a program is, or fail. \`command -v name\` is the same.
- \`test -e|-f|-d|-s path\`, \`[ -f path ]\`: Succeed if the path exists, is a file, is a directory, is not empty. Also \`-n text\`, \`-z text\`, \`a = b\`, \`a != b\`, integer \`a -eq|-ne|-lt|-le|-gt|-ge b\`, and \`!\` to negate.
- \`sleep seconds\`: Wait; decimals are fine.
- \`env\`: Print \`NAME=value\` lines.
- \`true\`, \`false\`, \`exit [0-255]\`: Succeed, fail, or end the script.
- \`break\`, \`continue\`: Leave a loop, or go to its next pass.

Windows spellings are accepted for the same commands: \`dir\` (ls), \`type file.txt\` (cat), \`copy\` (cp), \`move\` and \`ren\` (mv), \`del\` and \`erase\` (rm), \`md\` (mkdir -p), \`rd\` (rmdir, or rm -r with \`/s\`), \`cls\` and \`clear\` (nothing), \`where\` (which), \`set NAME=value\` and \`$env:NAME = 'value'\` (assignment). \`$env:NAME\` reads a variable. Their switches are limited to \`/y\`, \`/q\`, \`/f\` and \`/s\`; anything else runs natively.

## Examples

\`\`\`torque-script
# Build into a fresh directory and record what was built
OUT="build output"
rm -rf "$OUT" && mkdir -p "$OUT"
bun build src/index.ts --outdir "$OUT" > "$OUT/build.log" 2>&1
write "$OUT/version.txt" "revision $(git rev-parse --short HEAD)"
\`\`\`

\`\`\`torque-script
# Install only when needed, then count the tests
test -d node_modules || bun install
COUNT=$(ls tests/*.test.ts | wc -l)
echo "running $((COUNT)) test files"
NODE_ENV=test bun test 2>&1 | tail -20
\`\`\`

\`\`\`torque-script
# Works as typed on Windows and on macOS
.\\node_modules\\.bin\\tsc --version
copy config.example.json config.json
dir src
\`\`\`

\`\`\`torque-script
# Test every package, from any folder of the project
cd %ROOT%
failed=0
for dir in packages/*/; do
  if [ -f "$dir/package.json" ]; then
    echo "testing $dir"
    bun test --cwd "$dir" >> "%ROOT%/test.log" 2>&1 || failed=$((failed + 1))
  fi
done
if [ $failed -gt 0 ]; then
  echo "$failed packages failed, see %ROOT%/test.log"
  exit 1
fi
\`\`\`

## What runs natively instead

Syntax outside the sections above is not an error. Torque runs the whole script, unchanged, with a native interpreter on the device and first prints one line such as \`torque: running with bash (uses a case statement)\`. This covers functions, \`case\`, \`select\`, here-documents, background jobs (\`&\`), subshells and \`{ }\` groups, backticks, process substitution, arrays, \`read\`, \`$?\` and \`$@\`, \`\${NAME:-default}\`, pipes and input redirection on a whole \`if\` or loop, \`break 2\`, built-in flags not listed above (\`ls -la\`, \`rm -v\`), PowerShell cmdlets, object pipelines and \`if (…) { }\` blocks, and batch syntax (\`%VAR%\`, \`goto\`, \`if exist\`).

\`%ROOT%\` still works there: in bash, sh, zsh and PowerShell scripts it becomes a reference to the \`TORQUE_ROOT\` environment variable, quoted so that a path with spaces stays whole and left alone inside single quotes; in batch scripts it becomes \`%TORQUE_ROOT%\`; in any other language (\`#!python3\`, \`#!node\`) the path itself is written in, escaped for a string literal. \`TORQUE_ROOT\` is set for every script that mentions \`%ROOT%\`.

The interpreter is chosen by the look of the script:

- On macOS and Linux: bash (or sh without bash); pwsh for PowerShell syntax when it is installed.
- On Windows: PowerShell by default and for PowerShell syntax, cmd for batch syntax, Git Bash for POSIX shell syntax when \`bash.exe\` is on PATH.

A native script only works where that shell and its programs exist, so a function written for bash will not run on a Windows device without Git Bash. If no interpreter is available the run ends with status 127 and an explanation.

A first line starting with \`#!\` picks the interpreter and skips translation entirely: \`#!bash\`, \`#!sh\`, \`#!zsh\`, \`#!pwsh\`, \`#!powershell\`, \`#!cmd\`, \`#!python3\`, \`#!node\`, \`#!bun\`, or a full path such as \`#!/usr/bin/env python3\`.

\`\`\`torque-script
#!python3
import json, sys
print(json.dumps({"python": sys.version_info[:2]}))
\`\`\`

## Files

Save a script as \`name.trs\`.

- \`torque-engine run name.trs one two\` runs it in the current directory. Arguments are \`$1\` … \`$9\`, also available as the variables \`ARG1\` … \`ARG9\`; \`ARGS\` holds all of them joined by spaces. A script that runs natively receives them as its real arguments too.
- \`torque-engine run -f path\` runs a file of any name; \`torque-engine run 'echo hi'\` runs a line; with no script it reads standard input.
- \`torque-engine compile name.trs\` prints the translation for this system.
- \`--shell bash|powershell|cmd\` right after \`run\` or \`compile\` picks the target. \`run\` then insists on the portable subset: a script outside it is reported as a \`Script line:column: reason\` error instead of running natively.

## Things to know

- The script is checked before anything runs, so a portable script with a mistake changes nothing.
- A failing command stops the script and its status becomes the script's, inside loops and \`if\` bodies too. Add \`|| true\` to carry on, or test it with \`if\`.
- \`$NAME\` holding \`a b\` is still one argument. To pass several arguments, write them out.
- Use \`write\` and \`append\` for file content with special characters; \`echo text > file\` works too.
- Programs must exist on the device: \`grep\`, \`sed\` and \`curl\` flags are not available on every Windows machine. The built-ins always are.
`

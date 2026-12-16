# Interactive interface

The interactive session renders inline, in the terminal's normal screen: there is no alternate
screen, so everything that is finished stays in the scrollback and can be scrolled, searched and
copied like any other terminal output. Only the bottom of the screen, the *live region*, is
redrawn: the task in progress, the input box and the status lines.

```
  ● Ran ls src  [22ms]                         ┐
                                               │ scrollback: written once
  The src directory contains one file.         │
                                               ┘
  Writing… (4.0s · ↓ ~59 tokens)               ┐
─────────────────────────────────────────      │
> next prompt                                  │ live region: redrawn
─────────────────────────────────────────      │
  auto mode on · esc to interrupt  model       │
  ~/projects/app                               ┘
```

## Data flow

```
keys ──> input editor ──┐
agent events ───────────┼──> reducer ──> state ──> view ──> screen.render (live region)
slash commands ─────────┘        └──> permanent items ──> screen.print (scrollback)
```

- **Reducer** (`src/tui/state.ts`): a pure function from the current state and an action (an
  edit of the input, an agent event, a command result) to the next state plus the items that
  are now final and go to the scrollback.
- **View** (`src/tui/view.ts`): composes the live region from the state: one row per subagent
  running in the background, with its current step and tool, the pending answer, one card per
  running tool, a phase indicator, the input box, the command list and the status lines.
  Subagent rows stay while no turn runs, since a subagent outlives the turn that started it.
  `src/tui/permanent.ts` formats the scrollback items. The card of an `edit_file` or
  `write_file` call shows the counts of added and removed lines in its head and, under it, the
  first changed region with line numbers; for a file of credentials, the counts alone. A command
  that exits with a code other than 0 shows
  it in the head, and one killed by a signal from outside, such as the kernel's when memory runs
  out, names the signal. A failed call shows under its head the first line of its error, or, for
  a command stopped before it exited, `stopped` (by an interrupt or the task's time limit, which
  the end of the turn names) or `timed out` (its own timeout): its output comes first in the
  result and the reason last. The model's text, file content, command lines and
  messages from tools and providers have escape sequences, control bytes and Unicode
  bidirectional controls removed before they are drawn, so a row shows the characters it holds,
  in their order. A request for approval is the exception: what it shows is what runs, so those
  characters are written as their code points instead (see [Approvals](#approvals)).
- **Screen** (`src/tui/screen.ts`): draws frames; it knows nothing about the agent.
- **Controller** (`src/cli/repl.ts`): wires the terminal, the keys, the agent and the commands
  together and schedules redraws at up to 30 frames per second.

## Screen engine

- **One logical row is one physical row.** Rows are split at embedded newlines and truncated
  to the terminal width before drawing, so the engine always knows how many rows to erase.
- **Differential drawing.** When the live region keeps its height, only the rows that changed
  are rewritten. Each frame is written with a single `write` inside synchronized-output markers,
  so terminals that support them never show a half-drawn frame.
- **Height limit.** A live region taller than the terminal cannot be erased reliably and would
  leave stray rows behind. Frames are limited to one row less than the terminal height by
  dropping rows from the top; the input box and the status lines at the bottom always stay
  visible.
- **Resizing.** After a resize the terminal re-wraps rows that were drawn at the old width; the
  engine computes how many physical rows the previous frame now occupies before erasing it.
- **Printing.** Text for the scrollback is written above the live region, which is then redrawn
  below it.

## Streaming Markdown

Answers arrive token by token, but Markdown can only be rendered correctly once a block is
complete; an unclosed code fence, for example, changes how everything after it looks.

The pending text is therefore split into a *settled* part and a *pending* part
(`src/tui/markdown-stream.ts`). A block is settled when a blank line outside a fenced code block
is followed by a line that starts a new block. Settled blocks are rendered once and written to
the scrollback; the pending block is re-rendered in the live region on every frame. An indented
line after a blank line can continue the previous block (a paragraph inside a list item), so it
does not settle it. Any remaining text is settled when a tool call starts or the turn ends.

## Input

- Key sequences are decoded by `src/tui/keys.ts`. A lone `ESC` byte is ambiguous (the Escape key
  or the start of a longer sequence split across reads), so it is resolved after 30 ms without
  further input.
- Bracketed paste delivers pasted text as one event; line breaks in it become newlines in the
  prompt instead of submitting it. Escape sequences and control characters are removed from
  anything inserted into the prompt.
- On xterm-compatible terminals the session enables the extended key reporting mode
  (`modifyOtherKeys`) so `Shift+Enter` arrives distinctly from `Enter`. The kitty keyboard
  protocol form (CSI u) is recognized as well. Terminals that report neither send `Shift+Enter`
  as `Enter`; `Alt+Enter` and `\` followed by `Enter` insert a newline everywhere.
- While a task runs, the next prompt can be typed, but it is sent only once the task ends.
- Submitted prompts and commands form a history (`src/cli/prompt-history.ts`) of at most 100
  entries and 1 MiB, the oldest dropped first, without blank entries or a repeat of the latest
  one. A prompt over 64 KiB, such as a large paste, is not kept. `↑` on the first line of the
  input recalls the newest entry and keeps the text being typed as a draft; while browsing, `↑`
  and `↓` walk the history wherever the cursor is, even when a recalled command opens the command
  list, and `↓` past the newest entry restores the draft. Editing a recalled entry ends browsing.
  Recalled entries are cleaned like pasted text, since a one-shot prompt kept in a session file
  can hold escape sequences. `/clear` keeps the history. It lives in memory and, when a session
  file is attached, in that file.
- `Shift+Tab` steps through the execution modes, from `auto` to `ask` to `readonly` and back to
  `auto`, also while a task runs: the tool broker reads the mode before every tool call, so the
  switch applies from the next one. Each press but the last one narrows what a task can change, so
  stopping changes from `ask` never passes through `auto`; from `ask` to `readonly`, reads of
  credentials without a sandbox stop asking, since `readonly` does not hold them. It does not stop
  or undo a call already running: a command started in `auto` runs to its end. Each switch prints a
  line in the scrollback, the only record of which mode the tool calls around it ran in. The status
  line shows the mode, in `ask` mode followed by the number of approvals kept
  (`ask mode on · 2 approvals`), then the sandbox profile when the tools run in one
  (`inspect sandbox`, `workspace sandbox`, `security sandbox`), with the `Shift+Tab` hint when no
  task runs and the interrupt hint while one does, so the latter stays visible in narrow terminals.
  With no task running and subagents in the background, the hint says that `Esc` cancels them
  instead. With the command list open, `Shift+Tab` completes the selected command, like `Tab`.
- The right side of the status line starts with the background work, in green: `2 jobs` running,
  and `3 subagents`, or `4+1 subagents` when one waits for a slot. Each part appears only while
  there is such work, also between tasks, and it is the last part dropped in a narrow terminal.
  The session reads the counts again at the end of each tool call, at each background event and
  when a subagent starts or ends its run, since jobs and subagents change outside any turn.
- The editor (`src/tui/input-editor.ts`) is a pure function from the input state and a key to the
  next input state, plus signals for submit, interrupt and end of file.

## Automatic continuation

When a background job ends or becomes ready, or a subagent ends, while the session is idle, the
session starts a turn on its own: a line says "Continuing on background events.", the runtime
notes follow as info lines (for a subagent, its title and how it ended), and the turn runs like
any other. Esc and `Ctrl+C` interrupt it, the current mode applies, and the session file saves it.
Events that arrive within 250 ms of each other share one turn. The agent never reads the job's
output from the event itself: the note names the log.

- **Idle** means no task and no slash command running, an empty prompt, and no exit armed by
  `Ctrl+C`. While you type, the turn waits; a prompt you send takes the pending events with it, so
  you go first and nothing is lost.
- **Limit.** At most 5 automatic turns in a row that start background work (a job or a
  subagent); then a notice says continuation is paused, and the pending events wait for your next
  prompt. A turn that starts nothing is not counted: it only takes events of work that already
  exists, which cannot go on forever, so many subagents reporting at different times are all
  heard. The limit counts turns, not model requests: each turn keeps its own step limit and
  `--timeout`. Only a prompt you send renews it.
- **Suspension.** Continuation stops until your next prompt when you interrupt a task (automatic or
  not), when you cancel the subagents with `Esc`, and when a turn ends other than `done` (an
  error, a limit, an interrupt). Cancelling a `/compact` does not suspend it. Jobs keep running,
  and their events are delivered with your next prompt.
- **`/clear`.** Jobs started before it keep running, and `bash_jobs` still shows them, but their
  events are no longer reported: nothing in the new conversation explains them, so they neither
  reach the model nor start a turn. Subagents started before it are cancelled, and their reports
  dropped.
- Only the interactive session continues on its own; a one-shot run ends with its task.

## Questions

A command can ask a question that only the next line answers, as `/apply` and `/discard` do with
`--sandbox workspace`: `Apply 3 changes to the project? Type apply 7F2C to confirm; anything else
cancels.` The question is printed as a warning line, and the next line submitted, whatever it
says, is its answer: a prompt or a command typed then is an answer too, and an empty line, `Esc`
or `Ctrl+C` cancels. The code is drawn when the question is asked, so nothing typed or pasted
before it can confirm it. Answers are not kept in the prompt history. While a question waits,
no automatic turn starts; a running task goes on.

What the sandbox changed is written to the scrollback as a summary: each path with its change,
the lines added and removed, modes, link targets and the excerpt of up to ten diffs, with the
files that run without being invoked marked. After an application, a report lists what was
applied and what was not, with the reason.

## Approvals

In `ask` mode, the tool broker hands each call it must not run without the operator to the
session's approver (`src/cli/repl.ts`), which shows it and waits for the answer.

- **The request, in the scrollback.** It is written once, in full, when the call starts waiting
  (`src/tui/render/approval.ts`): the sandbox the call runs in (`none` without one, and the profile
  with `but this tool runs outside it` for a tool of the host), the directory and every line of a
  command, each replacement of an `edit_file` call as removed and added lines, the size of a
  `write_file` content and its first 40 lines, as a diff in hunks against the file it replaces or
  as the content of a new file, the server, effect and arguments of an MCP call as JSON, and
  the other arguments by name. When the file a write reaches differs from the path, through a
  link, it is named on a `Writes to` line. Long lines wrap and nothing is cut short, and a wrapped
  row never passes for a line of its own, since in a command a line break separates two commands:
  each line of a body starts with a marker (`$` for a command's first line and `>` for the next
  ones, `-` and `+` for an edit, `-`, `+` and `│` for the removed, added and unchanged lines of a
  diff, `│` for an MCP call's JSON), and only the rows that continue a
  line have none; a field's value keeps to its rows, its line feeds written as `<U+000A>`. Each
  character a terminal would hide or show as something else (control characters but the line
  feed, format characters such as bidirectional controls and zero-width spaces, line and paragraph
  separators, spaces other than U+0020, lone surrogates, the characters Unicode lets a renderer
  leave out such as variation selectors and Hangul fillers, and the blank Braille pattern) is
  written as its code point,
  `<U+202E>`, in yellow, by `reviewText` (`src/sanitize/display.ts`), instead of being removed as
  everywhere else, so what the operator reads is what runs. Argument names come from the model too,
  and are shown the same way.
- **The diff of a write.** The broker reads the file a `write_file` call replaces through the
  backend that runs the call, before asking (`replacedFile`), so in a sandbox it is the file as the
  sandbox sees it, and the interface compares it with the call's own content (`textDiff`, three
  lines of context, hunks numbered as in a unified diff). The added lines therefore always come
  from the call, whatever a sandbox's worker sends. A `Change` field says what was compared: the
  lines removed and added, a last line that gains or loses its line break, a new file, or why the
  whole content is shown instead (a binary or non-UTF-8 file, one over 1 MiB, a path that is not a
  regular file, or a change of more than 1000 edits). A file of credentials, found as the reads of
  credentials are without a sandbox and by its name in one, is not read, so that its secrets are
  not shown, and `Change` says so. Once written, in any mode, its card shows the counts of lines
  added and removed and none of the lines: those removed are the file's. The file is read once, when the request opens; a read that
  fails, takes more than 10 s or is interrupted leaves the request with the content alone.
- **The choice, in the live region.** It takes the place of the input box and the status lines,
  and the draft in the input box is kept for after. It names the call on one line, cut to the
  frame, asks the question and lists the options (`src/tui/approval.ts`): `Allow once`, one option
  for each scope the call can be approved for, `Deny and give a reason` and `Deny`. The project
  option says where the changes go: to the host's files without a sandbox, to the overlay with
  `workspace`. The rule and title are yellow without a sandbox, blue in one.
  The phase indicator says `Waiting for approval…`, and the call's row shows
  `[waiting for approval]` instead of a running time, which starts once the call is answered.
- **Keys.** The selection starts on `Deny`, so `Enter` alone never approves. A key counts only once
  the keyboard has been idle for 400 ms since the request opened: each earlier key is dropped and
  restarts the wait, so a key typed or held as the request appears, such as the `Enter` of the
  prompt, answers nothing, and the hints say so until then. `↑`/`↓` and the digits select an
  option, and only `Enter` confirms it; `v` writes the rest of a long `write_file` diff or content
  to the scrollback; `Esc` denies. Any other key, pasted text included, means the keys are meant for
  something else, as when the operator goes on typing the next prompt: it puts the selection back
  on `Deny` and starts the wait again, so a digit and an `Enter` typed among other text answer
  nothing. `Deny and give a reason` opens an
  input whose text reaches the model with the denial; `Enter` sends it and `Esc` goes back to the
  options. `Ctrl+C` is not handled by the request: it interrupts the task, as everywhere else, and
  the request ends with it, without an answer.
- **One at a time.** The agent's calls run one after another, so the approver holds one request;
  a second, which the agent does not make, would be refused. A request ends without an answer when
  its call is withdrawn: the task interrupted, the engagement's window closed for a command, or the
  session closing. The scrollback then says that the call did not run. Each answer is recorded in
  the scrollback (`Allowed once.`, `Denied: <reason>`). An approval kept for the session is
  announced on a line of its own only once it is kept, as its call is cleared to run
  (`SessionApprovals.onKept`): the answer says only that it will be kept, since the call may still
  be refused after it, by a lost sandbox or a file that changed, and then keeps nothing.
- **The count.** An approval is kept as its call is cleared to run, so the status line's count is
  read again at the end of each tool call and after each command; `/approvals` lists and revokes
  them.

## Interrupting and exiting

- `Esc` or `Ctrl+C` during a task aborts it. The abort reaches the HTTP request and every
  process group started by the tools; completed tool results stay in the conversation. If the
  task does not stop, a second `Ctrl+C` exits anyway. Subagents running in the background, or
  waiting for a slot, are cancelled too.
- `Esc` with no task running and subagents in the background cancels them, and a line says
  "Background subagents cancelled." Their cancellations reach the model with your next prompt;
  they do not start a turn.
- A slash command and a task never run at the same time: a prompt submitted while a command such
  as `/model` is still resolving is refused, so the agent is never changed mid-task.
- If an unexpected error reaches the session, the terminal is restored (raw mode, cursor, key
  reporting) before the error is printed and nullrivet exits with code 1.
- `Ctrl+C` on an empty prompt with no task running arms an exit; a second `Ctrl+C` within two
  seconds exits with code 0, since nothing is interrupted. Typing anything disarms it. Leaving
  while a task is still stopping exits with 130. A signal from outside exits with 130 for
  `SIGINT`, 143 for `SIGTERM` and 129 for `SIGHUP`.
- With `--sandbox workspace`, exiting discards the changes not applied. `/exit` and `Ctrl+D` show
  them first and ask: `apply <code>` applies them and exits, `discard` discards them and exits,
  and any other answer keeps the session. The first `Ctrl+C` counts them, and the status line says
  how many the second discards (`Press Ctrl+C again to exit and discard 3 changes`); while the
  sandbox is being replaced, after `/apply` or `/discard`, it does not arm the exit. A signal from
  outside discards them without asking; a report of an application that had already run then goes
  to stderr.
- On exit the live region is erased, the cursor is shown, raw mode, bracketed paste and the
  extended key mode are turned off, and every remaining process group is killed. The scrollback
  is left as it is.

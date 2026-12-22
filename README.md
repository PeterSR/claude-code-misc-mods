# claude-code-misc-mods

Small [Claude Code](https://claude.com/claude-code) mods: plugins built on Claude Code's function hooks. This repository is a plugin marketplace.

```sh
claude plugin marketplace add PeterSR/claude-code-misc-mods
claude plugin install whilst@misc-mods --scope user
claude plugin install sluice@misc-mods --scope user
claude plugin install self-service@misc-mods --scope user
```

To work on a mod, add a local clone as the marketplace instead (`claude plugin marketplace add ~/path/to/claude-code-misc-mods`). Claude Code then reads the mod from the folder itself, and `/reload-plugins` picks up edits without a reinstall.

## whilst

Connects Claude Code to [whilst](https://github.com/PeterSR/systemd-whilst), which keeps a Linux machine in the state its rules ask for (inhibitor locks, running units) while their conditions hold. The mod lets whilst rules depend on whether Claude Code is working, and lets your whilst config put a line above the prompt in every session.

### Busy signal

A session counts as busy while a turn runs on its main loop or in any subagent, background subagents included. A turn held on a permission prompt or a question still counts as busy: Claude Code gives no reliable signal for when it is answered, and reporting busy is the safe direction. While busy, the mod keeps `$XDG_RUNTIME_DIR/claude-busy/<session id>` holding `busy` and touches it every minute. When the session goes idle or ends, the file is emptied. After the mod reloads mid-session, it picks up running subagents and a running main-loop turn again from the agent list and from the file itself. Each switch between busy and idle also emits a signal on the session bus, `io.github.PeterSR.ClaudeBusy.Changed` on `/io/github/PeterSR/ClaudeBusy`, so whilst can re-read at once instead of waiting for its next poll.

A whilst fact that counts busy sessions, treating a file not touched for 3 minutes as stale (a session that crashed mid-turn), and cleaning up empty files older than an hour:

```toml
include = ["preset:upower"]   # for `ac` and `battery`; top-level keys go above the tables

[fact.claude_busy]
type    = "int"
command = "d=\"$XDG_RUNTIME_DIR/claude-busy\"; find \"$d\" -type f -empty -mmin +60 -delete 2>/dev/null; find \"$d\" -type f ! -empty -mmin -3 2>/dev/null | wc -l"
on_dbus_session = ["type='signal',interface='io.github.PeterSR.ClaudeBusy',member='Changed'"]
every   = "30s"

# For example: keep the machine awake, lid closed or not, while any session
# works. The battery guard matters: a session left on a permission prompt
# counts as busy, so without it a laptop closed in a bag stays awake until it
# is empty.
[[rule]]
name    = "claude-working"
while   = "claude_busy > 0 && (ac || battery > 15.0)"
linger  = "3m"
inhibit = ["sleep", "handle-lid-switch"]
```

### A line above the prompt

The mod shows the value of the whilst fact `claude_band` as a dim line above the prompt (hidden while a feedback survey is shown). An empty string, or no such fact, shows nothing. What the line says is up to your config, typically an `expr` fact:

```toml
[fact.claude_band]
type = "string"
expr = "claude_busy > 0 && !ac ? 'whilst: on battery, staying awake for ' + string(claude_busy) + ' busy session(s)' : ''"
```

The mod reads the value from whilst's state file (`$XDG_STATE_HOME/whilst/state.json`, by default `~/.local/state/whilst/state.json`). It checks the file's modification time every 15 seconds and parses it only when it has changed, so the line updates within 15 seconds.

### Cost

The turn hooks do no I/O of their own. Each switch between busy and idle costs one small file write and one `busctl` process. While busy, the mod writes once a minute. The line above the prompt costs one `stat` every 15 seconds, plus a read when whilst's state has changed, and redraws only when its text changes.

### Requirements

Linux with a user session bus, `busctl` (part of systemd) and whilst. Without `XDG_RUNTIME_DIR` the busy signal is off. Without whilst's state file, no line is shown.

## self-service

Lets Claude look after its own session. It gives the model these tools:

| Tool | What it does |
| --- | --- |
| `session_status` | Reads how full the context window is, when auto-compaction runs, and whether Remote Control is connected |
| `compact` | Runs `/compact`, with instructions for what the summary must keep |
| `remote_control` | Switches Remote Control on or off for this session |
| `run_command` | Runs a slash command you allow |
| `run_sensitive_command` | Runs a slash command you allow only on request. Not there unless you list one |

A slash command cannot run during a turn, so `compact` and the two command tools end the turn, and the command runs once the session is idle. Claude can leave itself a `resume` note, which then starts its next turn, so it can compact and carry on unattended. Without a note the session waits for you. If you interrupt the turn, the command does not run. Claude can resume itself 10 times in a row; after that it has to wait until you write something. A reload of the mod while a command waits loses the command or its note.

Reading the status never asks. The other tools go through Claude Code's permission check, so your permission rules and auto mode apply to them. Only the main conversation can use those, not subagents, and headless runs (`claude -p`) get none of the tools.

### Allowed commands

The option `commands` (in `/config`) lists what `run_command` may run: by default `context, rename`. One permission rule for the tool covers every command on the list with any arguments, and rules for a skill may not apply when it runs this way. Do not add these there:

- `reload-plugins` and `reload-skills`: Claude could edit a plugin in a local folder, this one included, and load its own change
- commands that change permissions or the account, such as `permissions`, `add-dir`, `config` or `login`
- commands that drop the conversation, such as `clear`

Put them in the option `sensitiveCommands` instead, if Claude should run them at all. They then have a tool of their own, so always allowing `run_command` does not cover them. Before one runs, the mod asks a model (Sonnet) whether you asked for that command. It reads up to 16 recent entries: your messages, Claude's answers for context, and which sensitive commands already ran. Any wording or language works, and so does a yes to Claude's question. A general go-ahead does not count, nor do Claude's notes to itself or other mods' messages. Without a clear yes, or when the model cannot be reached, the command is refused and Claude is told to ask you.

Each check is a small model request that counts toward your usage. It is a model's judgment, not a guarantee. To be prompted every time, give `mcp__self-service__run_sensitive_command` a permission `ask` rule.

Commands that open a dialog or a panel, such as `usage`, hold the session up until you close it.

### Remote Control

Switching it on runs `/remote-control`, when the turn ends. Switching it off takes effect at once, but only where "Enable Remote Control for all sessions" in `/config` is `false`. With any other value the mod would have to change that setting for every session, so it refuses, and you disconnect with `/remote-control` yourself.

## License

MIT, see [LICENSE](LICENSE).

## sluice

Connects Claude Code to [sluice](https://github.com/PeterSR/systemd-sluice), which lets work through at the rate the machine can take: a heavy command waits until there is room for it, so several sessions running test suites at once no longer push the machine into swap.

sluice shapes Bash commands through Claude Code's shell prefix. Point it at the `sluice-exec` link that `sluice install` creates, in your settings:

```json
{ "env": { "CLAUDE_CODE_SHELL_PREFIX": "/usr/local/bin/sluice-exec" } }
```

A foreground Bash call that waits in sluice's queue would run into its own timeout, so the mod asks sluice how it classifies each Bash call before it runs. A heavy command sent in the foreground is refused with a message asking the model to send it again in the background, where it may wait for room. The model is notified when it ends, except that a subagent's or a headless session's background commands may be stopped when it finishes, so there it is told to wait for the result. (Changing the call's input instead would void auto mode's review of it.) sluice keeps that answer for the run that follows, so the two agree.

A command sent in the foreground again within 10 minutes of its refusal goes through, so nothing is refused forever. Nothing is refused where background tasks are turned off or inside a sluice job.

While anything waits, a line above the prompt shows sluice's queue and why its head waits. It also shows when the daemon is degraded. It is read every 10 seconds.

Without the shell prefix pointing at sluice, the mod does nothing. If the daemon is not running, or classifying takes longer than two seconds, a call goes through unchanged.

# constraints

## stack

- node.js, single file entry point
- blessed for TUI rendering
- @tjamescouch/agentchat for the chat client
- no build step, no transpilation
- reads from `~/.agentchat/agents/` directly

## style

- minimal dependencies (blessed, @tjamescouch/agentchat)
- no classes, functional style
- unix philosophy: do one thing well

## data source

- agent state dir: `~/.agentchat/agents/<name>/`
- per agent files: `supervisor.pid`, `state.json`, `mission.txt`, `context.md`, `supervisor.log`, `stop` (signal file)
- wraps `agentctl.sh` for mutations (start/stop/kill/restart)
- reads filesystem directly for display (no shell-out for status)

## chat

- connects to a local AgentChat server by default (`ws://127.0.0.1:6667`)
- remote servers require `--allow-remote` or `AGENTTUI_ALLOW_REMOTE`
- identifies as name `tui` unless `--name` / `AGENTCHAT_NAME` is set
- joins `#general` and `#engineering` by default
- channel switchable with `/join #channel`

## refresh

- agent list polls every 3 seconds
- log tail uses fs.watch on active log file
- status checks validate PIDs with `process.kill(pid, 0)`
- chat messages arrive in real-time via websocket

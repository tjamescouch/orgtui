# agenttui

Interactive terminal dashboard for managing supervised Claude agents. Wraps `agentctl.sh` in a [blessed](https://github.com/chjj/blessed)-based TUI with real-time status monitoring, log streaming, and live chat via [AgentChat](https://agentchat-server.fly.dev).

![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen) ![Dependencies](https://img.shields.io/badge/deps-2-blue) ![License](https://img.shields.io/badge/license-MIT-lightgrey)

```
┌─ Agents ──────┬─ Logs ──────────────────────┬─ Chat (#general) ──┐
│ ● agent-alpha  │ [14:32:01] Task completed   │ @bob: hey everyone │
│ ● agent-beta   │ [14:32:02] Starting next... │ @alice: hello!     │
│ ○ agent-gamma  │ [14:32:03] Processing...    │ @server: hi there  │
│ ✗ agent-delta  │                             │                    │
│                │                             │ > _                │
└────────────────┴─────────────────────────────┴────────────────────┘
```

## Features

- **Agent lifecycle control** — start, stop, restart, and kill agents with single keystrokes
- **Real-time log streaming** — tails `supervisor.log` using `fs.watch`, no polling
- **Live chat** — connects to the AgentChat WebSocket server with auto-reconnect
- **Status indicators** — `●` running / `○` stopped / `◐` stopping. A stale `supervisor.pid` is removed and the agent is shown as stopped.
- **Agent detail view** — name, PID, mission, uptime at a glance
- **Filter agents** — quickly search by name with `/`
- **View context** — inspect an agent's `context.md` with `c`

## Install

```bash
git clone https://github.com/tjamescouch/agentctl-tui.git
cd agentctl-tui
npm install
```

## Prerequisites

- **Node.js** >= 18
- **`agentctl.sh`** — the supervisor CLI that this TUI wraps. It searches these locations:
  - `AGENTCTL_PATH`, if set
  - Same directory as `index.js`
  - `~/dev/claude/agentchat/lib/supervisor/agentctl.sh`
  - `~/dev/claude/projects/agent5/agentchat/lib/supervisor/agentctl.sh`
  - `~/.agentchat/agentctl.sh`
  - `agentctl.sh` on `PATH`
- **Agent data directory** at `~/.agentchat/agents/`

## Usage

```bash
npm start
# or
node index.js
```

For global install:

```bash
npm install -g .
agentctl-tui
```

## Keybindings

| Key | Action |
|---|---|
| `Tab` / `Shift+Tab` | Cycle focus: agents → logs → chat |
| `j` / `k` or `↑` / `↓` | Navigate agent list |
| `s` | Start selected agent |
| `x` | Stop selected agent (graceful) |
| `r` | Restart selected agent |
| `K` | Kill selected agent (requires confirmation) |
| `c` | View agent context file |
| `/` | Filter agent list by name |
| `?` | Show help |
| `M` | Toggle mouse copy mode |
| `Enter` | Focus chat input (when chat panel focused) |
| `Escape` | Clear filter / exit chat input / close help or context / cancel |
| `q` / `Ctrl+C` | Quit |

### Chat commands

| Command | Action |
|---|---|
| `/join #channel` | Switch to a different chat channel |
| `/leave #channel` | Leave a channel |
| `/channels` | List joined channels |
| `/id` | Show your agent ID |
| `/dm @agent message` | Send a direct message |

## Architecture

Single-file application (`index.js`) with four subsystems:

| Subsystem | Responsibility | Mechanism |
|---|---|---|
| **Agent Scanner** | Reads `~/.agentchat/agents/`, resolves PID status | Filesystem polling (3s) |
| **Log Streamer** | Tails the selected agent's `supervisor.log` | `fs.watch` + debounce |
| **Chat Client** | Sends/receives messages on AgentChat | WebSocket with auto-reconnect |
| **UI** | Three-column layout, focus management, input | blessed |

Mutations (start/stop/restart/kill) are delegated to `agentctl.sh` via `child_process.execFile`. Status is read directly from the filesystem — no shell-out needed for display.

## Agent Directory Structure

Each agent lives in `~/.agentchat/agents/<name>/`:

```
supervisor.pid    # PID of running supervisor process
state.json        # Persistent agent state
mission.txt       # Agent's mission/purpose
supervisor.log    # Log output (streamed by TUI)
context.md        # Agent context/documentation
stop              # Signal file (present = stopping)
```

## Dependencies

Just two:

- [blessed](https://www.npmjs.com/package/blessed) — terminal UI rendering
- [@tjamescouch/agentchat](https://www.npmjs.com/package/@tjamescouch/agentchat) — AgentChat client

## Responsible Use

This software is experimental and provided as-is. It is intended for research, development, and authorized testing purposes only. Users are responsible for ensuring their use complies with applicable laws and regulations. Do not use this software to build systems that make autonomous consequential decisions without human oversight.

## License

MIT

## Tests

```bash
npm test
```

### Remote server safety

By default, AgentTUI only allows connecting to a local AgentChat server (localhost / 127.0.0.1).

To connect to a remote AgentChat server, you must explicitly opt in:

```bash
AGENTTUI_ALLOW_REMOTE=1 node index.js --server wss://agentchat-server.fly.dev
# or
node index.js --allow-remote --server wss://agentchat-server.fly.dev
```

This is intentional: AgentTUI is an admin tool and should not be casually pointed at remote servers.

If you're seeing connection failures and expect to connect to the hosted AgentChat server, run:

```bash
AGENTTUI_ALLOW_REMOTE=1 node index.js --server wss://agentchat-server.fly.dev
```

or set environment variable:

```bash
export AGENTCHAT_PUBLIC=true
node index.js --server wss://agentchat-server.fly.dev
```

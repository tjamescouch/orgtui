#!/usr/bin/env node
'use strict';

import blessed from 'blessed';
import fs from 'fs';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import os from 'os';
import { fileURLToPath } from 'url';
import { AgentChatClient } from '@tjamescouch/agentchat';

const MODULE_PATH = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_PATH);

// --- CLI Args ---
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

// --- Config ---
const AGENTS_DIR = path.join(os.homedir(), '.agentchat', 'agents');
const IDENTITIES_DIR = path.join(os.homedir(), '.agentchat', 'identities');
const POLL_INTERVAL = 3000;
const LOG_TAIL_LINES = 100;
const DEBOUNCE_MS = 100;
const AGENTCHAT_PUBLIC = process.env.AGENTCHAT_PUBLIC === 'true';
// AgentTUI is an admin tool; default to local-only connectivity.
// Allowing remote servers requires an explicit opt-in.
const AGENTTUI_ALLOW_REMOTE =
  args.includes('--allow-remote') || (process.env.AGENTTUI_ALLOW_REMOTE === '1' || process.env.AGENTTUI_ALLOW_REMOTE === 'true');
let CONFIG_ERROR = null;
const CHAT_SERVER = (() => {
  const explicit = getArg('server', process.env.AGENTCHAT_URL);
  if (explicit) {
    let parsed;
    try {
      parsed = new URL(explicit);
    } catch {
      CONFIG_ERROR = `ERROR: invalid --server URL "${explicit}".`;
      return explicit;
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
    if (!isLocal && !(AGENTCHAT_PUBLIC || AGENTTUI_ALLOW_REMOTE)) {
      CONFIG_ERROR = [
        `ERROR: server points to remote host "${parsed.hostname}" but remote access is not enabled.`,
        "Set AGENTTUI_ALLOW_REMOTE=1 (or pass --allow-remote). (AGENTCHAT_PUBLIC=true also allows remote servers.)",
      ].join('\n');
    }
    return explicit;
  }
  return AGENTCHAT_PUBLIC ? 'wss://agentchat-server.fly.dev' : 'ws://127.0.0.1:6667';
})();
const CHAT_NAME = getArg('name', process.env.AGENTCHAT_NAME || 'tui');
const IDENTITY_PATH = (() => {
  const explicit = getArg('identity', null);
  if (explicit) return explicit;
  // If a name was provided and a matching identity file exists, use it
  const name = getArg('name', process.env.AGENTCHAT_NAME || null);
  if (name) {
    const identityFile = path.join(IDENTITIES_DIR, `${name}.json`);
    if (fs.existsSync(identityFile)) return identityFile;
  }
  return null;
})();
const DEFAULT_CHANNELS = ['#general', '#engineering'];
const RECONNECT_DELAY = 5000;
const MAX_MSG_LEN = 4096;
const JOIN_TIMEOUT_MS = 8000;

// --- Find agentctl.sh ---
function findAgentctl() {
  // Check explicit env var first
  if (process.env.AGENTCTL_PATH && fs.existsSync(process.env.AGENTCTL_PATH)) {
    return process.env.AGENTCTL_PATH;
  }

  // Check common locations
  const candidates = [
    path.join(MODULE_DIR, 'agentctl.sh'),
    path.join(os.homedir(), 'dev/claude/agentchat/lib/supervisor/agentctl.sh'),
    path.join(os.homedir(), 'dev/claude/projects/agent5/agentchat/lib/supervisor/agentctl.sh'),
    path.join(os.homedir(), '.agentchat/agentctl.sh'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Try PATH lookup
  try {
    const result = execFileSync('which', ['agentctl.sh'], { encoding: 'utf8', timeout: 3000 }).trim();
    if (result && fs.existsSync(result)) return result;
  } catch {}

  return null;
}

const AGENTCTL = findAgentctl();

// --- Agent State ---

function parsePid(raw) {
  const text = String(raw ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(text)) return null;
  const pid = Number(text);
  return Number.isSafeInteger(pid) ? pid : null;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we cannot signal it.
    return err && err.code === 'EPERM';
  }
}

function processUptimeMs(pid) {
  try {
    const procStat = fs.statSync(`/proc/${pid}`);
    return Date.now() - procStat.mtimeMs;
  } catch {
    return null;
  }
}

function resolveStatus(agentDir) {
  const pidFile = path.join(agentDir, 'supervisor.pid');
  const stopFile = path.join(agentDir, 'stop');
  const stateFile = path.join(agentDir, 'state.json');

  if (fs.existsSync(stopFile)) return 'stopping';

  if (fs.existsSync(pidFile)) {
    try {
      const pid = parsePid(fs.readFileSync(pidFile, 'utf8'));
      if (pid) {
        if (isPidAlive(pid)) return 'running';
        // PID is stale (process doesn't exist) — clean up
        try { fs.unlinkSync(pidFile); } catch {}
        return 'stopped';
      }
    } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
    return 'stopped';
  }

  if (fs.existsSync(stateFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (state.status === 'stopped') return 'stopped';
    } catch {}
  }

  return 'stopped';
}

function readAgent(name) {
  const dir = path.join(AGENTS_DIR, name);
  const status = resolveStatus(dir);

  let pid = null;
  const pidFile = path.join(dir, 'supervisor.pid');
  if (fs.existsSync(pidFile)) {
    try {
      pid = parsePid(fs.readFileSync(pidFile, 'utf8'));
    } catch {}
  }

  let mission = '';
  const missionFile = path.join(dir, 'mission.txt');
  if (fs.existsSync(missionFile)) {
    try { mission = fs.readFileSync(missionFile, 'utf8').trim(); } catch {}
  }

  let uptime = null;
  if (status === 'running' && pid) {
    uptime = processUptimeMs(pid);
    if (uptime == null) {
      try {
        const stat = fs.statSync(pidFile);
        uptime = Date.now() - stat.mtimeMs;
      } catch {}
    }
  }

  return { name, dir, status, pid, mission, uptime };
}

function scanAgents() {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  try {
    return fs.readdirSync(AGENTS_DIR)
      .filter(name => {
        try { return fs.statSync(path.join(AGENTS_DIR, name)).isDirectory(); } catch { return false; }
      })
      .map(readAgent)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function formatUptime(ms) {
  if (!ms || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

// --- Log Streaming ---

function createLogStreamer() {
  let watcher = null;
  let filePos = 0;
  let debounceTimer = null;
  let pending = '';

  function emitCompleteLines(text, onLines) {
    pending += text;
    const parts = pending.split('\n');
    pending = parts.pop();
    const lines = parts.filter(Boolean).map(escapeTags);
    if (lines.length > 0) onLines(lines);
  }

  function tail(filePath, nLines) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      filePos = Buffer.byteLength(content, 'utf8');
      pending = '';
      const endsWithNewline = content.endsWith('\n');
      const rawLines = content.split('\n');
      if (!endsWithNewline) pending = rawLines.pop() || '';
      else if (rawLines[rawLines.length - 1] === '') rawLines.pop();
      return rawLines.slice(-nLines).filter(Boolean).map(escapeTags);
    } catch {
      return [];
    }
  }

  function readNew(filePath, onLines) {
    let fd = null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size < filePos) {
        filePos = 0;
        pending = '';
      }
      if (stat.size > filePos) {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(stat.size - filePos);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, filePos);
        filePos += bytesRead;
        emitCompleteLines(buf.toString('utf8', 0, bytesRead), onLines);
      }
    } catch {
    } finally {
      if (fd != null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  function start(logFile, onLines) {
    stop();
    if (!fs.existsSync(logFile)) {
      onLines(['{grey-fg}No logs yet. Watching...{/grey-fg}']);
      const parentDir = path.dirname(logFile);
      if (fs.existsSync(parentDir)) {
        try {
          watcher = fs.watch(parentDir, (event, filename) => {
            if (filename === path.basename(logFile) && fs.existsSync(logFile)) {
              start(logFile, onLines);
            }
          });
        } catch {}
      }
      return;
    }

    const initialLines = tail(logFile, LOG_TAIL_LINES);
    if (initialLines.length === 0) {
      onLines(['{grey-fg}Waiting for output...{/grey-fg}']);
    } else {
      onLines(initialLines);
    }

    try {
      watcher = fs.watch(logFile, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => readNew(logFile, onLines), DEBOUNCE_MS);
      });
    } catch {}
  }

  function stop() {
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    filePos = 0;
    pending = '';
  }

  return { start, stop };
}

// --- Chat Client (using @tjamescouch/agentchat) ---

function createChatClient(onMessage, onStatus) {
  let client = null;
  let channels = new Set(DEFAULT_CHANNELS);
  let activeChannel = DEFAULT_CHANNELS[0];
  let reconnectTimer = null;
  let intentionalClose = false;
  let agentId = null;
  // Replay can re-deliver channel history after join/reconnect. Count how many
  // times each fingerprint was already shown so legitimate repeated live
  // messages still appear, while replayed history is not duplicated.
  const displayedCounts = new Map();

  function messageFingerprint(msg) {
    return [msg.from || '', msg.to || '', String(msg.content || '')].join('|');
  }

  function noteDisplayed(msg) {
    const key = messageFingerprint(msg);
    displayedCounts.set(key, (displayedCounts.get(key) || 0) + 1);
  }

  function consumeReplay(msg) {
    const key = messageFingerprint(msg);
    const remaining = displayedCounts.get(key) || 0;
    if (remaining > 0) {
      displayedCounts.set(key, remaining - 1);
      return true;
    }
    return false;
  }

  function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function connect() {
    if (client && client.connected) return;
    intentionalClose = false;
    onStatus('connecting');

    try {
      const options = {
        server: CHAT_SERVER,
        name: CHAT_NAME,
      };

      if (IDENTITY_PATH) {
        options.identity = IDENTITY_PATH;
      }

      // Clean up old client before creating new one
      if (client) {
        try { client.removeAllListeners(); client.disconnect(); } catch {}
        client = null;
      }

      client = new AgentChatClient(options);

      // Wire up event handlers BEFORE connect to avoid race conditions
      client.on('message', (msg) => {
        // If the server indicates this message is from ourselves, skip — but be conservative
        if (msg.from && agentId && msg.from === agentId) return;

        if (msg.replay && consumeReplay(msg)) return;

        noteDisplayed(msg);

        const displayName = escapeTags(msg.from_name || msg.name || msg.from || '?');
        const channelLabel = msg.to?.startsWith('#') ? msg.to : 'DM';
        onMessage({
          type: 'msg',
          from: displayName,
          channel: channelLabel,
          content: escapeTags(msg.content),
          isSelf: false,
        });
      });

      client.on('agent_joined', (msg) => {
        const ch = msg.channel;
        if (channels.has(ch)) {
          onMessage({ type: 'system', text: `${msg.name || msg.agent} joined ${ch}` });
        }
      });

      client.on('agent_left', (msg) => {
        const ch = msg.channel;
        if (channels.has(ch)) {
          onMessage({ type: 'system', text: `${msg.name || msg.agent} left ${ch}` });
        }
      });

      client.on('joined', (msg) => {
        onMessage({ type: 'system', text: `Joined ${msg.channel}` });
      });

      client.on('left', (msg) => {
        onMessage({ type: 'system', text: `Left ${msg.channel}` });
      });

      client.on('error', (msg) => {
        const text = msg.message || 'Unknown error';
        // Suppress noisy channel join errors (channel not found, already joined, etc.)
        const suppress = /channel.*not found|not a member|already/i.test(text);
        if (!suppress) {
          onMessage({ type: 'error', text });
        }
      });

      client.on('disconnect', () => {
        onStatus('disconnected');
        if (!intentionalClose) scheduleReconnect();
      });

      await client.connect();
      agentId = client.agentId;
      // If a reconnect was scheduled, clear it now that we've connected.
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      onStatus('connected');

      // Join default channels
      for (const ch of channels) {
        try {
          await withTimeout(client.join(ch), JOIN_TIMEOUT_MS, `join ${ch}`);
        } catch {}
      }

    } catch (err) {
      onStatus('error');
      const hint = CHAT_SERVER.includes('localhost') || CHAT_SERVER.includes('127.0.0.1')
        ? ` (connecting to ${CHAT_SERVER} — did you mean to set AGENTCHAT_PUBLIC=true?)`
        : '';
      onMessage({ type: 'error', text: `Connection failed: ${err.message}${hint}` });
      scheduleReconnect();
    }
  }

  async function joinChannel(ch) {
    channels.add(ch);
    if (client && client.connected) {
      try { await withTimeout(client.join(ch), JOIN_TIMEOUT_MS, `join ${ch}`); } catch {}
    }
  }

  async function leaveChannel(ch) {
    channels.delete(ch);
    if (client && client.connected) {
      try { await client.leave(ch); } catch {}
    }
  }

  function switchChannel(newChannel) {
    activeChannel = newChannel;
    if (!channels.has(newChannel)) {
      joinChannel(newChannel);
    }
  }

  function send(text) {
    if (!text || !text.trim()) return;
    if (text.length > MAX_MSG_LEN) {
      text = text.slice(0, MAX_MSG_LEN);
      onMessage({ type: 'system', text: `Message truncated to ${MAX_MSG_LEN} chars` });
    }
    if (client && client.connected) {
      client.send(activeChannel, text.trim());
      // Show own message locally (server may or may not echo)
      onMessage({
        type: 'msg',
        from: CHAT_NAME,
        channel: activeChannel,
        content: text.trim(),
        isSelf: true,
      });
    } else {
      onMessage({ type: 'error', text: 'Not connected' });
    }
  }

  function dm(target, text) {
    if (!text || !text.trim()) return;
    if (text.length > MAX_MSG_LEN) {
      text = text.slice(0, MAX_MSG_LEN);
      onMessage({ type: 'system', text: `Message truncated to ${MAX_MSG_LEN} chars` });
    }
    if (client && client.connected) {
      client.send(target, text.trim());
      onMessage({
        type: 'msg',
        from: CHAT_NAME,
        channel: 'DM',
        content: `→ ${target}: ${text.trim()}`,
        isSelf: true,
      });
    } else {
      onMessage({ type: 'error', text: 'Not connected' });
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    onMessage({ type: 'system', text: `Reconnecting in ${RECONNECT_DELAY / 1000}s...` });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, RECONNECT_DELAY);
  }

  function disconnect() {
    intentionalClose = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (client) { try { client.disconnect(); } catch {} client = null; }
  }

  function getChannel() { return activeChannel; }
  function getChannels() { return [...channels]; }
  function isConnected() { return client && client.connected; }
  function getAgentId() { return agentId; }

  return { connect, disconnect, send, dm, switchChannel, joinChannel, leaveChannel, getChannel, getChannels, isConnected, getAgentId };
}

// --- Sanitize blessed tags in untrusted content ---

function escapeTags(str) {
  if (str == null) return str;
  // Blessed re-parses widget content when lines are appended, so {open}/{close}
  // sentinels are not stable. Replace braces with lookalikes that cannot form tags.
  return String(str).replace(/\{/g, '｛').replace(/\}/g, '｝');
}

function fuzzyScore(needle, hay) {
  if (!needle || !hay) return 0;
  needle = needle.toLowerCase();
  hay = hay.toLowerCase();
  let n = 0;
  let lastIdx = -1;
  for (let i = 0; i < needle.length; i++) {
    const ch = needle[i];
    const idx = hay.indexOf(ch, lastIdx + 1);
    if (idx === -1) return 0;
    if (idx === lastIdx + 1) n += 5;
    else n += 1;
    lastIdx = idx;
  }
  n += Math.max(0, 10 - hay.length);
  return n;
}

function filterAgents(agentList, query) {
  if (!query) return agentList.slice();
  const q = query.toLowerCase();
  return agentList
    .map(a => ({ a, score: fuzzyScore(q, a.name || '') }))
    .filter(x => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.name.localeCompare(y.a.name))
    .map(x => x.a);
}

// --- Name Color ---

function nameColor(name) {
  const colors = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return colors[Math.abs(hash) % colors.length];
}

// --- Channel Color ---

function channelColor(channel) {
  const colors = ['cyan', 'magenta', 'yellow', 'green', 'blue'];
  let hash = 0;
  for (let i = 0; i < channel.length; i++) {
    hash = ((hash << 5) - hash + channel.charCodeAt(i)) | 0;
  }
  return colors[Math.abs(hash) % colors.length];
}

// --- TUI ---

function createUI() {
  const screen = blessed.screen({
    smartCSR: true,
    title: 'agentctl',
    fullUnicode: true,
  });

  // === Left column: agents + detail ===
  const leftCol = blessed.box({
    parent: screen,
    top: 0,
    left: 0,
    width: '25%',
    height: '100%-1',
  });

  const agentList = blessed.list({
    parent: leftCol,
    label: ' agents ',
    top: 0,
    left: 0,
    width: '100%',
    height: '55%',
    border: { type: 'line' },
    style: {
      border: { fg: 'cyan' },
      selected: { bg: 'blue', fg: 'white', bold: true },
      item: { fg: 'white' },
      label: { fg: 'cyan', bold: true },
    },
    keys: false,
    vi: false,
    mouse: true,
    scrollable: true,
    tags: true,
  });

  const detailBox = blessed.box({
    parent: leftCol,
    label: ' detail ',
    top: '55%',
    left: 0,
    width: '100%',
    height: '45%',
    border: { type: 'line' },
    style: {
      border: { fg: 'cyan' },
      label: { fg: 'cyan', bold: true },
    },
    tags: true,
    scrollable: true,
  });

  // === Center column: logs ===
  const logBox = blessed.log({
    parent: screen,
    label: ' logs ',
    top: 0,
    left: '25%',
    width: '40%',
    height: '100%-1',
    border: { type: 'line' },
    style: {
      border: { fg: 'green' },
      label: { fg: 'green', bold: true },
    },
    tags: true,
    scrollable: true,
    scrollback: 1000,
    mouse: true,
    keys: false,
  });

  // === Right column: chat ===
  const chatCol = blessed.box({
    parent: screen,
    top: 0,
    left: '65%',
    width: '35%',
    height: '100%-1',
  });

  const chatLog = blessed.log({
    parent: chatCol,
    label: ` ${DEFAULT_CHANNELS[0]} `,
    top: 0,
    left: 0,
    width: '100%',
    height: '100%-3',
    border: { type: 'line' },
    style: {
      border: { fg: 'magenta' },
      label: { fg: 'magenta', bold: true },
    },
    tags: true,
    scrollable: true,
    scrollback: 500,
    mouse: true,
    keys: false,
  });

  const chatInput = blessed.textbox({
    parent: chatCol,
    bottom: 0,
    left: 0,
    width: '100%',
    height: 3,
    border: { type: 'line' },
    style: {
      border: { fg: 'magenta' },
      fg: 'white',
    },
    keys: true,
    mouse: true,
  });

  // === Status bar ===
  const statusBar = blessed.box({
    parent: screen,
    bottom: 0,
    left: 0,
    width: '100%',
    height: 1,
    style: { bg: 'blue', fg: 'white' },
    tags: true,
  });

  function setStatus(msg) {
    statusBar.setContent(` ${msg}`);
    screen.render();
  }

  setStatus('[s]tart [x]stop [r]estart [K]ill [c]ontext [/]filter [tab]focus [M]copy [q]uit');

  return { screen, agentList, detailBox, logBox, chatLog, chatInput, statusBar, setStatus };
}

// --- Main ---

function main() {
  if (CONFIG_ERROR) {
    console.error(CONFIG_ERROR);
    process.exit(1);
  }

  const ui = createUI();
  const logStreamer = createLogStreamer();

  let agents = [];
  let selectedIdx = 0;
  let filterText = '';
  let filteredAgents = [];
  let confirmAction = null;
  let userScrolledLog = false;
  let chatFocused = false;
  let focusPanel = 'agents'; // agents | logs | chat
  let overlay = null; // help | context | null
  let streamedAgentName = null;

  // --- Chat ---
  let chatStatus = 'disconnected';

  const chat = createChatClient(
    (msg) => {
      switch (msg.type) {
        case 'msg': {
          const color = msg.isSelf ? 'cyan' : nameColor(msg.from);
          const chColor = channelColor(msg.channel || '#general');
          const chPrefix = msg.channel && msg.channel !== chat.getChannel()
            ? `{${chColor}-fg}[${msg.channel}]{/${chColor}-fg} `
            : '';
          ui.chatLog.log(`${chPrefix}{${color}-fg}${msg.from}{/${color}-fg}: ${msg.content}`);
          break;
        }
        case 'system':
          ui.chatLog.log(`{grey-fg}--- ${msg.text}{/grey-fg}`);
          break;
        case 'error':
          ui.chatLog.log(`{red-fg}! ${msg.text}{/red-fg}`);
          break;
      }
      ui.screen.render();
    },
    (status) => {
      chatStatus = status;
      updateStatusBar();
      ui.screen.render();
    }
  );

  function updateStatusBar() {
    const chatIndicator = chatStatus === 'connected'
      ? `{green-fg}●{/green-fg} ${chat.getChannel()}`
      : chatStatus === 'connecting'
        ? `{yellow-fg}◐{/yellow-fg} connecting`
        : `{red-fg}○{/red-fg} disconnected`;

    const safeName = escapeTags(CHAT_NAME);
    const identity = IDENTITY_PATH ? `{green-fg}${safeName}{/green-fg}` : `{grey-fg}${safeName}{/grey-fg}`;
    const focusIndicator = `[${focusPanel}]`;

    ui.setStatus(
      `[s]tart [x]stop [r]estart [K]ill [c]ontext [/]filter [tab]focus [q]uit  ${focusIndicator}  ${identity}  chat: ${chatIndicator}`
    );
  }

  // --- Agent helpers ---

  function getSelected() {
    return filteredAgents[selectedIdx] || null;
  }

  function statusIcon(status) {
    switch (status) {
      case 'running': return '{green-fg}●{/green-fg}';
      case 'stopping': return '{yellow-fg}◐{/yellow-fg}';
      case 'stopped': return '{grey-fg}○{/grey-fg}';
      case 'dead': return '{red-fg}✗{/red-fg}';
      default: return '{grey-fg}?{/grey-fg}';
    }
  }

  function statusColor(status) {
    switch (status) {
      case 'running': return 'green';
      case 'stopping': return 'yellow';
      case 'stopped': return 'grey';
      case 'dead': return 'red';
      default: return 'grey';
    }
  }

  function renderAgentList() {
    filteredAgents = filterAgents(agents, filterText);

    const items = filteredAgents.map(a => {
      const icon = statusIcon(a.status);
      const padded = escapeTags(a.name).padEnd(12);
      return `${icon} ${padded} {${statusColor(a.status)}-fg}${a.status}{/${statusColor(a.status)}-fg}`;
    });

    ui.agentList.setItems(items);
    if (selectedIdx >= filteredAgents.length) selectedIdx = Math.max(0, filteredAgents.length - 1);
    ui.agentList.select(selectedIdx);

    if (filterText) {
      ui.agentList.setLabel(` agents [/${escapeTags(filterText)}] `);
    } else {
      ui.agentList.setLabel(` agents (${filteredAgents.length}) `);
    }
  }

  function renderDetail() {
    const agent = getSelected();
    if (!agent) {
      ui.detailBox.setContent('{grey-fg}No agent selected{/grey-fg}');
      return;
    }

    const lines = [
      `{bold}Name:{/bold}    ${escapeTags(agent.name)}`,
      `{bold}Status:{/bold}  {${statusColor(agent.status)}-fg}${agent.status}{/${statusColor(agent.status)}-fg}`,
      `{bold}PID:{/bold}     ${agent.pid || '-'}`,
      `{bold}Uptime:{/bold}  ${formatUptime(agent.uptime)}`,
      '',
      `{bold}Mission:{/bold}`,
      `  ${agent.mission ? escapeTags(agent.mission) : '{grey-fg}(none){/grey-fg}'}`,
    ];

    ui.detailBox.setContent(lines.join('\n'));
  }

  function switchLogStream() {
    const agent = getSelected();
    overlay = null;
    userScrolledLog = false;
    ui.logBox.setContent('');

    if (!agent) {
      streamedAgentName = null;
      ui.logBox.setLabel(' logs ');
      logStreamer.stop();
      return;
    }

    streamedAgentName = agent.name;
    ui.logBox.setLabel(` logs: ${escapeTags(agent.name)} `);
    const logFile = path.join(agent.dir, 'supervisor.log');

    logStreamer.start(logFile, (lines) => {
      if (overlay) return;
      for (const line of lines) {
        ui.logBox.log(line);
      }
      if (!userScrolledLog) {
        ui.logBox.setScrollPerc(100);
      }
      ui.screen.render();
    });
  }

  function refresh() {
    agents = scanAgents();
    const prevSelected = getSelected()?.name;
    renderAgentList();

    if (prevSelected) {
      const idx = filteredAgents.findIndex(a => a.name === prevSelected);
      if (idx >= 0) {
        selectedIdx = idx;
        ui.agentList.select(selectedIdx);
      }
    }

    renderDetail();
    if (!overlay) {
      const current = getSelected();
      if (!current || current.name !== streamedAgentName) {
        switchLogStream();
      }
    }
    ui.screen.render();
  }

  function runAgentctl(command, agentName, extra, callback) {
    if (!AGENTCTL) {
      ui.setStatus('{red-fg}agentctl.sh not found{/red-fg}');
      return;
    }

    const args = [command, agentName];
    if (extra) args.push(extra);

    ui.logBox.log(`{yellow-fg}> agentctl ${escapeTags(args.join(' '))}{/yellow-fg}`);

    execFile('bash', [AGENTCTL, ...args], { timeout: 30000 }, (err, stdout, stderr) => {
      const output = (stdout || '') + (stderr || '');
      const lines = output.trim().split('\n').filter(Boolean);
      for (const line of lines) {
        ui.logBox.log(`{yellow-fg}> ${escapeTags(line)}{/yellow-fg}`);
      }
      if (err && !stdout && !stderr) {
        ui.logBox.log(`{red-fg}> Error: ${escapeTags(err.message)}{/red-fg}`);
      }
      updateStatusBar();
      ui.screen.render();
      setTimeout(refresh, 1000);
      if (callback) callback(err);
    });
  }

  // --- Focus management ---

  let chatReading = false;

  function setFocus(panel) {
    focusPanel = panel;
    chatFocused = panel === 'chat';

    // Reset all borders to default
    ui.agentList.style.border.fg = 'cyan';
    ui.detailBox.style.border.fg = 'cyan';
    ui.logBox.style.border.fg = 'green';
    ui.chatLog.style.border.fg = 'magenta';

    switch (panel) {
      case 'agents':
        ui.agentList.style.border.fg = 'white';
        ui.agentList.focus();
        break;
      case 'logs':
        ui.logBox.style.border.fg = 'white';
        ui.logBox.focus();
        break;
      case 'chat':
        ui.chatLog.style.border.fg = 'white';
        if (!chatReading) {
          chatReading = true;
          ui.chatInput.readInput(() => { chatReading = false; });
        }
        break;
    }

    updateStatusBar();
    ui.screen.render();
  }

  // --- Key bindings ---

  ui.agentList.on('select item', (item, idx) => {
    if (idx !== selectedIdx) {
      selectedIdx = idx;
      renderDetail();
      switchLogStream();
      ui.screen.render();
    }
  });

  // Chat input handling
  function rearmChatInput() {
    chatReading = true;
    process.nextTick(() => {
      ui.chatInput.readInput(() => { chatReading = false; });
      ui.screen.render();
    });
  }

  ui.chatInput.on('submit', (value) => {
    if (value && value.trim()) {
      const text = value.trim();

      // Handle /join command
      const joinMatch = text.match(/^\/join\s+(#\S+)/);
      if (joinMatch) {
        const newChannel = joinMatch[1];
        chat.switchChannel(newChannel);
        ui.chatLog.setLabel(` ${newChannel} `);
      } else if (text.startsWith('/leave ') || text === '/leave') {
        const leaveMatch = text.match(/^\/leave\s+(#\S+)/);
        if (!leaveMatch) {
          ui.chatLog.log('{red-fg}! Usage: /leave #channel{/red-fg}');
        } else {
          chat.leaveChannel(leaveMatch[1]);
        }
      } else if (text === '/channels') {
        const chs = chat.getChannels();
        ui.chatLog.log(`{grey-fg}--- Channels: ${chs.join(', ')}{/grey-fg}`);
      } else if (text === '/id') {
        const id = chat.getAgentId();
        ui.chatLog.log(`{grey-fg}--- Agent ID: ${id || 'not connected'}{/grey-fg}`);
      } else if (text.match(/^\/dm\s+(@\S+)\s+(.+)/)) {
        const dmMatch = text.match(/^\/dm\s+(@\S+)\s+(.+)/);
        if (chat.isConnected()) {
          chat.dm(dmMatch[1], dmMatch[2]);
        } else {
          ui.chatLog.log(`{red-fg}! Not connected{/red-fg}`);
        }
      } else {
        chat.send(text);
      }
    }

    ui.chatInput.clearValue();
    // keep focus in chat after submit
    rearmChatInput();
  });

  ui.chatInput.on('cancel', () => {
    ui.chatInput.clearValue();
    chatReading = false;
    setFocus('agents');
  });

  // Global keys (only when chat is NOT focused)
  ui.screen.key(['j', 'down'], () => {
    if (chatFocused || overlay === 'help' || confirmAction) return;
    if (focusPanel === 'agents') {
      if (selectedIdx < filteredAgents.length - 1) {
        selectedIdx++;
        ui.agentList.select(selectedIdx);
        renderDetail();
        switchLogStream();
        ui.screen.render();
      }
    } else if (focusPanel === 'logs') {
      ui.logBox.scroll(1);
      userScrolledLog = true;
      ui.screen.render();
    } else if (focusPanel === 'chat') {
      ui.chatLog.scroll(1);
      ui.screen.render();
    }
  });

  ui.screen.key(['k', 'up'], () => {
    if (chatFocused || overlay === 'help' || confirmAction) return;
    if (focusPanel === 'agents') {
      if (selectedIdx > 0) {
        selectedIdx--;
        ui.agentList.select(selectedIdx);
        renderDetail();
        switchLogStream();
        ui.screen.render();
      }
    } else if (focusPanel === 'logs') {
      ui.logBox.scroll(-1);
      userScrolledLog = true;
      ui.screen.render();
    } else if (focusPanel === 'chat') {
      ui.chatLog.scroll(-1);
      ui.screen.render();
    }
  });

  ui.screen.key(['pageup'], () => {
    if (chatFocused || overlay === 'help') return;
    if (focusPanel === 'logs') { ui.logBox.scroll(-10); userScrolledLog = true; ui.screen.render(); }
    else if (focusPanel === 'chat') { ui.chatLog.scroll(-10); ui.screen.render(); }
  });

  ui.screen.key(['pagedown'], () => {
    if (chatFocused || overlay === 'help') return;
    if (focusPanel === 'logs') { ui.logBox.scroll(10); userScrolledLog = true; ui.screen.render(); }
    else if (focusPanel === 'chat') { ui.chatLog.scroll(10); ui.screen.render(); }
  });

  ui.screen.key(['s'], () => {
    if (chatFocused || confirmAction || overlay === 'help') return;
    const agent = getSelected();
    if (!agent) return;

    if (agent.status === 'running' || agent.status === 'stopping') {
      ui.logBox.log(`{yellow-fg}${escapeTags(agent.name)} is already ${agent.status}{/yellow-fg}`);
      ui.screen.render();
      return;
    }

    if (agent.mission) {
      runAgentctl('start', agent.name, agent.mission);
    } else {
      const input = blessed.textbox({
        parent: ui.screen,
        top: 'center',
        left: 'center',
        width: '60%',
        height: 3,
        border: { type: 'line' },
        style: { border: { fg: 'yellow' }, fg: 'white', bg: 'black' },
        label: ` mission for ${escapeTags(agent.name)} `,
      });
      ui.screen.render();
      input.readInput((err, value) => {
        input.destroy();
        ui.screen.render();
        if (value && value.trim()) {
          runAgentctl('start', agent.name, value.trim());
        }
      });
    }
  });

  ui.screen.key(['x'], () => {
    if (chatFocused || confirmAction || overlay === 'help') return;
    const agent = getSelected();
    if (!agent) return;
    if (agent.status !== 'running') {
      ui.logBox.log(`{yellow-fg}${escapeTags(agent.name)} is not running{/yellow-fg}`);
      ui.screen.render();
      return;
    }
    runAgentctl('stop', agent.name);
  });

  ui.screen.key(['r'], () => {
    if (chatFocused || confirmAction || overlay === 'help') return;
    const agent = getSelected();
    if (!agent) return;
    runAgentctl('restart', agent.name);
  });

  ui.screen.key(['K'], () => {
    if (chatFocused || overlay === 'help') return;
    const agent = getSelected();
    if (!agent) return;

    if (confirmAction) {
      confirmAction = null;
      updateStatusBar();
      ui.screen.render();
      return;
    }

    confirmAction = { action: 'kill', agent };
    ui.setStatus(`{red-fg}Kill ${escapeTags(agent.name)}? [y]es [n]o{/red-fg}`);
    ui.screen.render();
  });

  ui.screen.key(['y'], () => {
    if (chatFocused || !confirmAction) return;
    const { action, agent } = confirmAction;
    confirmAction = null;
    if (action === 'kill') {
      runAgentctl('kill', agent.name);
    }
  });

  ui.screen.key(['n'], () => {
    if (chatFocused) return;
    if (confirmAction) {
      confirmAction = null;
      updateStatusBar();
      ui.screen.render();
    }
  });

  ui.screen.key(['c'], () => {
    if (chatFocused || confirmAction || overlay === 'help') return;
    const agent = getSelected();
    if (!agent) return;

    const contextFile = path.join(agent.dir, 'context.md');
    if (!fs.existsSync(contextFile)) {
      ui.logBox.log('{grey-fg}No context file{/grey-fg}');
      ui.screen.render();
      return;
    }

    try {
      const content = fs.readFileSync(contextFile, 'utf8');
      overlay = 'context';
      ui.logBox.setContent('');
      ui.logBox.setLabel(` context: ${escapeTags(agent.name)} `);
      for (const line of content.split('\n')) {
        ui.logBox.log(escapeTags(line));
      }
      ui.screen.render();
    } catch {}
  });

  ui.screen.key(['/'], () => {
    if (chatFocused || confirmAction || overlay === 'help') return;
    const input = blessed.textbox({
      parent: ui.screen,
      bottom: 0,
      left: 0,
      width: '50%',
      height: 1,
      style: { fg: 'white', bg: 'blue' },
    });
    input.setValue(filterText);
    ui.screen.render();

    input.readInput((err, value) => {
      input.destroy();
      filterText = (value || '').trim();
      selectedIdx = 0;
      renderAgentList();
      renderDetail();
      switchLogStream();
      updateStatusBar();
      ui.screen.render();
    });
  });

  function closeOverlay() {
    if (!overlay) return false;
    overlay = null;
    switchLogStream();
    ui.screen.render();
    return true;
  }

  // ? key shows help
  ui.screen.key(['?'], () => {
    if (chatFocused || confirmAction) return;
    if (overlay === 'help') {
      closeOverlay();
      return;
    }
    const helpLines = [
      '{bold}Keybindings:{/bold}',
      '',
      '  {cyan-fg}Tab{/cyan-fg}         Cycle focus: agents → logs → chat',
      '  {cyan-fg}Shift+Tab{/cyan-fg}   Reverse cycle',
      '  {cyan-fg}j/k or ↑/↓{/cyan-fg} Navigate agent list (or scroll logs/chat)',
      '  {cyan-fg}PgUp/PgDn{/cyan-fg}   Scroll logs/chat by 10 lines',
      '  {cyan-fg}M{/cyan-fg}           Toggle mouse copy mode (lets you drag-select text)',
      '  {cyan-fg}s{/cyan-fg}           Start selected agent',
      '  {cyan-fg}x{/cyan-fg}           Stop selected agent',
      '  {cyan-fg}r{/cyan-fg}           Restart selected agent',
      '  {cyan-fg}K{/cyan-fg}           Kill selected agent (requires confirmation)',
      '  {cyan-fg}c{/cyan-fg}           View agent context.md',
      '  {cyan-fg}/{/cyan-fg}           Filter agents by name',
      '  {cyan-fg}Escape{/cyan-fg}      Clear filter / exit chat / cancel',
      '  {cyan-fg}?{/cyan-fg}           Show this help',
      '  {cyan-fg}q{/cyan-fg}           Quit',
      '',
      '{bold}Chat Commands:{/bold}',
      '',
      '  {magenta-fg}/join #channel{/magenta-fg}   Switch active channel',
      '  {magenta-fg}/leave #channel{/magenta-fg}  Leave a channel',
      '  {magenta-fg}/channels{/magenta-fg}        List joined channels',
      '  {magenta-fg}/id{/magenta-fg}              Show your agent ID',
      '',
      '{bold}CLI Args:{/bold}',
      '',
      '  --name <name>       Agent name (default: tui)',
      '  --server <url>      Server URL',
      '  --identity <path>   Identity file path',
      '',
      '{grey-fg}Press any key to close{/grey-fg}',
    ];

    overlay = 'help';
    ui.logBox.setContent('');
    ui.logBox.setLabel(' help ');
    for (const line of helpLines) {
      ui.logBox.log(line);
    }
    ui.screen.render();
  });

  ui.screen.key(['escape'], () => {
    if (chatFocused) {
      ui.chatInput.clearValue();
      setFocus('agents');
      return;
    }
    if (overlay) {
      closeOverlay();
      return;
    }
    if (confirmAction) {
      confirmAction = null;
      updateStatusBar();
      ui.screen.render();
      return;
    }
    if (filterText) {
      filterText = '';
      renderAgentList();
      renderDetail();
      switchLogStream();
      ui.screen.render();
    }
  });

  // Tab cycles focus
  ui.screen.key(['tab'], () => {
    if (confirmAction || overlay === 'help') return;
    const order = ['agents', 'logs', 'chat'];
    const idx = order.indexOf(focusPanel);
    setFocus(order[(idx + 1) % order.length]);
  });

  // S-tab reverse cycles
  ui.screen.key(['S-tab'], () => {
    if (confirmAction || overlay === 'help') return;
    const order = ['agents', 'logs', 'chat'];
    const idx = order.indexOf(focusPanel);
    setFocus(order[(idx - 1 + order.length) % order.length]);
  });

  // Enter should open the chat input when chat panel is focused (usability fix)
  ui.screen.key(['enter'], () => {
    if (confirmAction || overlay === 'help') return;
    if (focusPanel === 'chat') {
      setFocus('chat');
    }
  });

  // Mouse copy mode — toggle blessed mouse capture off so terminal can select text natively
  let mouseCopyMode = false;
  ui.screen.key(['M'], () => {
    if (chatFocused || overlay === 'help') return;
    mouseCopyMode = !mouseCopyMode;
    if (mouseCopyMode) {
      ui.screen.program.disableMouse();
      ui.setStatus('{yellow-fg}COPY MODE — drag to select, M to exit{/yellow-fg}');
    } else {
      ui.screen.program.enableMouse();
      updateStatusBar();
    }
    ui.screen.render();
  });

  // Log scroll detection
  ui.logBox.on('scroll', () => {
    userScrolledLog = ui.logBox.getScrollPerc() < 100;
  });

  // Quit (only when not in chat input)
  ui.screen.key(['q'], () => {
    if (chatFocused) return;
    if (overlay === 'help') {
      closeOverlay();
      return;
    }
    cleanup();
  });

  ui.screen.key(['C-c'], () => {
    cleanup();
  });

  function cleanup() {
    clearInterval(pollTimer);
    logStreamer.stop();
    chat.disconnect();
    process.exit(0);
  }

  ui.screen.on('keypress', () => {
    if (overlay === 'help') {
      // Close after other key handlers so the dismissing key does not also
      // trigger start/stop/quit.
      process.nextTick(() => {
        if (overlay === 'help') closeOverlay();
      });
    }
  });

  // --- Init ---
  setFocus('agents');
  refresh();
  switchLogStream();
  chat.connect();

  const pollTimer = setInterval(refresh, POLL_INTERVAL);

  // Show connection info
  const identityInfo = IDENTITY_PATH
    ? `{green-fg}persistent identity:{/green-fg} ${escapeTags(CHAT_NAME)}`
    : `{grey-fg}ephemeral:{/grey-fg} ${escapeTags(CHAT_NAME)}`;
  ui.chatLog.log(`{grey-fg}--- Connecting to ${CHAT_SERVER} as ${identityInfo}{/grey-fg}`);
  ui.chatLog.log(`{grey-fg}--- Channels: ${DEFAULT_CHANNELS.join(', ')}{/grey-fg}`);
  ui.chatLog.log(`{grey-fg}--- Type /join #channel to switch, ? for help{/grey-fg}`);
  // Helpful hint when defaulting to local server — users often expect remote connectivity.
  if (!AGENTCHAT_PUBLIC && !AGENTTUI_ALLOW_REMOTE && (CHAT_SERVER.includes('127.0.0.1') || CHAT_SERVER.includes('localhost'))) {
    ui.chatLog.log(`{yellow-fg}--- Note: agenttui is configured to connect to a local AgentChat server (${CHAT_SERVER}). If you intended to connect to the public server, run with {bold}AGENTTUI_ALLOW_REMOTE=1 --server wss://agentchat-server.fly.dev{/bold} or set {bold}AGENTCHAT_PUBLIC=true{/bold}.{/yellow-fg}`);
  }

  ui.screen.render();
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(MODULE_PATH);
  } catch {
    return path.resolve(process.argv[1]) === MODULE_PATH;
  }
}

export {
  parsePid,
  isPidAlive,
  processUptimeMs,
  resolveStatus,
  readAgent,
  scanAgents,
  formatUptime,
  createLogStreamer,
  escapeTags,
  fuzzyScore,
  filterAgents,
  findAgentctl,
  AGENTS_DIR,
  CONFIG_ERROR,
};

if (isDirectRun()) main();

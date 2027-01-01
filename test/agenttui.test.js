import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const INDEX = path.join(ROOT, 'index.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('agenttui confirmed-bug regressions', () => {
  let tmp;
  let agentsDir;
  let mods;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenttui-test-'));
    agentsDir = path.join(tmp, '.agentchat', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    process.env.HOME = tmp;
    mods = await import(pathToFileURL(INDEX).href + `?t=${Date.now()}`);
  });

  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('does not start the TUI when imported', () => {
    assert.equal(typeof mods.resolveStatus, 'function');
    assert.equal(typeof mods.filterAgents, 'function');
  });

  it('rejects invalid PIDs and accepts decimal PIDs only', () => {
    assert.equal(mods.parsePid('123'), 123);
    assert.equal(mods.parsePid('123abc'), null);
    assert.equal(mods.parsePid('0'), null);
    assert.equal(mods.parsePid(''), null);
  });

  it('treats EPERM as a live process and does not delete the pid file', () => {
    const dir = path.join(agentsDir, 'eperm-agent');
    fs.mkdirSync(dir, { recursive: true });
    const me = process.getuid();
    let foreign = null;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) <= 1) continue;
      try {
        if (fs.statSync(`/proc/${pid}`).uid !== me) {
          foreign = pid;
          break;
        }
      } catch {}
    }
    if (!foreign) return;
    fs.writeFileSync(path.join(dir, 'supervisor.pid'), `${foreign}\n`);
    assert.equal(mods.isPidAlive(Number(foreign)), true);
    assert.equal(mods.resolveStatus(dir), 'running');
    assert.equal(fs.existsSync(path.join(dir, 'supervisor.pid')), true);
  });

  it('cleans a stale pid and reports stopped', () => {
    const dir = path.join(agentsDir, 'stale-agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'supervisor.pid'), '999999\n');
    assert.equal(mods.resolveStatus(dir), 'stopped');
    assert.equal(fs.existsSync(path.join(dir, 'supervisor.pid')), false);
  });

  it('does not treat pid file junk as a live pid', () => {
    const dir = path.join(agentsDir, 'junk-pid');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'supervisor.pid'), `${process.pid}abc\n`);
    assert.equal(mods.resolveStatus(dir), 'stopped');
  });

  it('computes uptime from process start rather than pidfile mtime', () => {
    const dir = path.join(agentsDir, 'uptime-agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'supervisor.pid'), `${process.pid}\n`);
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(dir, 'supervisor.pid'), old, old);
    const agent = mods.readAgent('uptime-agent');
    assert.equal(agent.status, 'running');
    assert.ok(agent.uptime < 600_000, `uptime too large: ${agent.uptime}`);
  });

  it('filters agents by name only, not by directory path', () => {
    const list = [
      { name: 'agent-alpha', dir: '/home/me/.agentchat/agents/agent-alpha' },
      { name: 'delta', dir: '/home/me/.agentchat/agents/delta' },
      { name: 'junk-pid', dir: '/home/me/.agentchat/agents/junk-pid' },
    ];
    const hits = mods.filterAgents(list, 'agent').map((a) => a.name);
    assert.deepEqual(hits, ['agent-alpha']);
    assert.deepEqual(mods.filterAgents(list, 'home').map((a) => a.name), []);
    assert.deepEqual(mods.filterAgents(list, 'delta').map((a) => a.name), ['delta']);
  });

  it('escapes blessed tags so log lines cannot restyle the UI', () => {
    assert.equal(mods.escapeTags('{red-fg}INJECT{/red-fg}'), '｛red-fg｝INJECT｛/red-fg｝');
  });

  it('tails complete log lines and holds a trailing partial line', async () => {
    const logFile = path.join(tmp, 'partial.log');
    fs.writeFileSync(logFile, 'first\npartial');
    const streamer = mods.createLogStreamer();
    const seen = [];
    streamer.start(logFile, (lines) => seen.push(...lines));
    await sleep(50);
    assert.deepEqual(seen, ['first']);
    fs.appendFileSync(logFile, '-done\n{red-fg}TAG{/red-fg}\n');
    await sleep(250);
    streamer.stop();
    assert.ok(seen.includes('partial-done'), JSON.stringify(seen));
    assert.ok(seen.includes('｛red-fg｝TAG｛/red-fg｝'), JSON.stringify(seen));
    assert.equal(seen.includes('partial'), false);
  });

  it('searches for agentctl.sh beside index.js', () => {
    const beside = path.join(ROOT, 'agentctl.sh');
    const existed = fs.existsSync(beside);
    try {
      if (!existed) fs.writeFileSync(beside, '#!/bin/sh\n');
      assert.equal(mods.findAgentctl(), beside);
    } finally {
      if (!existed) fs.unlinkSync(beside);
    }
  });

  it('exits cleanly on an invalid --server URL', () => {
    const result = spawnSync(process.execPath, [INDEX, '--server', 'not a url'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: tmp },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid --server URL/);
    assert.doesNotMatch(result.stderr, /ERR_INVALID_URL/);
  });
});

#!/usr/bin/env node
// Regression test for the agent-name fuzzy filter used by the TUI.
import assert from 'node:assert/strict';
import { filterAgents, fuzzyScore } from './index.js';

assert.equal(fuzzyScore('agent', 'delta'), 0);
assert.ok(fuzzyScore('agent', 'agent-alpha') > fuzzyScore('ag', 'agent-alpha'));

const agents = [
  { name: 'agent-alpha', dir: '/home/ubuntu/.agentchat/agents/agent-alpha' },
  { name: 'agent-beta', dir: '/home/ubuntu/.agentchat/agents/agent-beta' },
  { name: 'delta', dir: '/home/ubuntu/.agentchat/agents/delta' },
];

assert.deepEqual(filterAgents(agents, 'agent').map((a) => a.name), ['agent-alpha', 'agent-beta']);
assert.deepEqual(filterAgents(agents, 'home').map((a) => a.name), []);
assert.deepEqual(filterAgents(agents, 'delta').map((a) => a.name), ['delta']);

console.log('fuzzy filter tests passed');

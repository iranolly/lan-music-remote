'use strict';

const BRIDGE_VERSION = '1.0.0';
const BRIDGE_HOST = '127.0.0.1';
const DEFAULT_BRIDGE_PORT = 31889;
const MAX_PORT_ATTEMPTS = 20;
const DISCOVERY_FILENAME = '.lan-remote-bridge.json';

const DEFAULT_RPC_TIMEOUT_MS = 8000;
const HEALTH_PROBE_TIMEOUT_MS = 2500;
const BRIDGE_UNRESPONSIVE_COOLDOWN_MS = 5000;
const LONG_RPC_TIMEOUT_MS = 30000;

const BRIDGE_IPC_CHANNELS = Object.freeze({
  READY: 'alger-bridge:ready',
  REQUEST: 'alger-bridge:request',
  RESPONSE: 'alger-bridge:response'
});

const SUPPORTED_ACTIONS = Object.freeze([
  'play',
  'pause',
  'toggle',
  'next',
  'prev',
  'mode',
  'volumeUp',
  'volumeDown',
  'favorite'
]);

const FORBIDDEN_RESPONSE_KEYS = Object.freeze([
  'playMusicUrl',
  'filePath',
  'token',
  'cookie',
  'lyric',
  'lrc',
  'tlyric',
  'yrc'
]);

module.exports = {
  BRIDGE_VERSION,
  BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  MAX_PORT_ATTEMPTS,
  DISCOVERY_FILENAME,
  DEFAULT_RPC_TIMEOUT_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  BRIDGE_UNRESPONSIVE_COOLDOWN_MS,
  LONG_RPC_TIMEOUT_MS,
  BRIDGE_IPC_CHANNELS,
  SUPPORTED_ACTIONS,
  FORBIDDEN_RESPONSE_KEYS
};

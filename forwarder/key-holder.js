'use strict';
// Key holder for the Liivo Studio workspace block (docs/block.md "The edit proxy key").
// tini starts it before any shell. It takes HANDOFF_KEY out of the environment,
// starts the entrypoint (the command in its arguments) without it, and starts and
// restarts the edit proxy, passing the key on a private pipe each time.
//
// The image runs it with a root-owned copy of node that uid 1000 may execute but
// not read, so the kernel refuses that user the process's environment, memory and
// open files; --disable-sigusr1 keeps a signal from opening the debugger. The edit
// proxy starts from the same copy (process.execPath, never a PATH lookup), with an
// environment built here from the container's own variables.
//
// The entrypoint writes one line on fd 3 when the edit proxy may start.
// node:child_process, node:fs, node:os, node:path only.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseKey } = require('./auth.js');

const BRIDGE_PORT = '4777';
const MAX_DELAY_SECONDS = 30;
// Signals passed on to the entrypoint, which ends up being the coder agent. SIGUSR1 is not one of them:
// --disable-sigusr1 ignores it.
const FORWARDED_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGUSR2', 'SIGWINCH'];

function log(message) {
  try {
    fs.writeSync(2, `osc-entrypoint: ${message}\n`);
  } catch {
    // a closed stderr never ends the holder
  }
}

const exitStatus = (code, signal) => (code === null ? 128 + os.constants.signals[signal] : code);

// Removes HANDOFF_KEY from this process's environment and returns it, or '' when it cannot be used.
function takeKey(env) {
  const value = env.HANDOFF_KEY || '';
  delete env.HANDOFF_KEY;
  if (!value) {
    log('WARNING: HANDOFF_KEY is not set (option HandoffKey): the edit proxy answers 503 to every request until the project is recreated');
    return '';
  }
  if (!parseKey(value)) {
    log('WARNING: HANDOFF_KEY is not 32 bytes of base64: the edit proxy answers 503 to every request until the project is recreated');
    return '';
  }
  return value;
}

// The edit proxy's whole environment. The defaults are those of osc-entrypoint.sh.
function proxyEnv(env) {
  const home = env.HOME || '/home/coder';
  return {
    PATH: env.PATH || '',
    HOME: home,
    PORT: env.PORT || '8080',
    PREVIEW_PORT: env.PREVIEW_PORT || '3000',
    PROJECT_DIR: env.PROJECT_DIR || `${home}/project`,
    LIIVO_INSTANCE: (env.OSC_HOSTNAME || '').split('.')[0],
    LIIVO_GATEWAY_URL: env.LIIVO_GATEWAY_URL || '',
    LIIVO_BRIDGE_PORT: BRIDGE_PORT,
  };
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    log('ERROR: the key holder needs the command to start');
    process.exit(1);
  }
  const key = takeKey(process.env);
  const env = proxyEnv(process.env);
  const script = path.join(process.env.LIIVO_LIB_DIR || __dirname, 'preview-forwarder.js');
  let proxy = null;
  let requested = false;
  let delay = 1;

  function startProxy() {
    const child = spawn(process.execPath, ['--disable-sigusr1', script], { env, stdio: ['pipe', 'inherit', 'inherit'] });
    proxy = child;
    let ended = false;
    const restart = (status) => {
      if (ended) return;
      ended = true;
      if (status === 2) {
        log('preview forwarder has a configuration error (exit 2), not restarting');
        return;
      }
      log(`preview forwarder exited (${status}), restarting in ${delay}s`);
      setTimeout(startProxy, delay * 1000);
      delay = Math.min(delay * 2, MAX_DELAY_SECONDS);
    };
    child.on('error', (e) => restart(e.code));
    child.on('exit', (code, signal) => restart(exitStatus(code, signal)));
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(key);
    }
  }

  const main = spawn(command, args, { env: process.env, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
  for (const signal of FORWARDED_SIGNALS) process.on(signal, () => main.kill(signal));
  main.on('error', (e) => {
    log(`ERROR: cannot start ${command} (${e.code})`);
    process.exit(1);
  });
  main.on('exit', (code, signal) => {
    if (proxy) proxy.kill('SIGKILL');
    process.exit(exitStatus(code, signal));
  });
  const control = main.stdio[3];
  if (control) {
    control.on('error', () => {});
    control.on('data', () => {
      if (requested) return;
      requested = true;
      startProxy();
    });
  }
}

main();

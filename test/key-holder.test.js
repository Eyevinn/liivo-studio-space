'use strict';
// Tests of forwarder/key-holder.js with the real osc-entrypoint.sh and edit proxy, a stub `coder` and a
// dummy key. The holder runs from a mode 0111 copy of node, as in the image, so the kernel's refusal is real.
// With tini on the machine (or TINI=<path>) it runs under tini too, as in the image; the tests that need
// tini are skipped without it. Linux only, not as root. No assertion prints a key or a process file.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const auth = require('../forwarder/auth.js');

const ROOT = path.join(__dirname, '..');
const ENTRYPOINT = path.join(ROOT, 'osc-entrypoint.sh');
const LIB = path.join(ROOT, 'forwarder');
const HOLDER = path.join(LIB, 'key-holder.js');
const HOST = 'tenant-proj.example.test';
const SKIP = process.platform !== 'linux' || process.getuid() === 0;

const KEY_BYTES = crypto.randomBytes(32);
const KEY = KEY_BYTES.toString('base64');

const read = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

let shared;
let node;
let tini = '';
const cleanups = [];
before(() => {
  if (SKIP) return;
  shared = fs.mkdtempSync(path.join('/tmp', 'lskh-bin-'));
  node = path.join(shared, 'node');
  fs.copyFileSync(process.execPath, node);
  fs.chmodSync(node, 0o111);
  const found = process.env.TINI || spawnSync('sh', ['-c', 'command -v tini']).stdout.toString().trim();
  if (found) {
    tini = path.join(shared, 'tini');
    fs.copyFileSync(found, tini);
    fs.chmodSync(tini, 0o111);
  }
});
after(() => shared && fs.rmSync(shared, { recursive: true, force: true }));
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()();
    } catch {
      // best effort
    }
  }
});

// ---- processes ----

function stat(pid) {
  const s = read(`/proc/${pid}/stat`);
  if (!s) return null;
  const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
  return { state: f[0], ppid: Number(f[1]) };
}
// the process and everything below it
function tree(root) {
  const all = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number);
  const parents = new Map(all.map((p) => [p, stat(p)?.ppid]));
  const found = [root];
  for (let i = 0; i < found.length; i++) for (const [p, pp] of parents) if (pp === found[i]) found.push(p);
  return found;
}
const cmdline = (pid) => read(`/proc/${pid}/cmdline`).split('\0');
const proxyPid = (root) => tree(root).find((p) => cmdline(p).some((a) => a.endsWith('preview-forwarder.js')));
const holderPid = (root) => tree(root).find((p) => cmdline(p).some((a) => a.endsWith('key-holder.js')) && cmdline(p)[0] === node);

const holds = (buf) => buf.includes(KEY) || buf.includes(KEY_BYTES);
function refused(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e.code === 'EACCES' || e.code === 'EPERM';
  }
}
// What the same user can read of a process: { environ, mem, fd } each true when the kernel refuses it.
function refusals(pid) {
  return {
    environ: refused(() => fs.readFileSync(`/proc/${pid}/environ`)),
    mem: refused(() => fs.closeSync(fs.openSync(`/proc/${pid}/mem`, 'r'))),
    fd: refused(() => fs.readdirSync(`/proc/${pid}/fd`)),
  };
}
// Is the key in anything readable of the process: command line, environment, memory or open files?
function exposes(pid) {
  const attempt = (fn) => {
    try {
      return fn();
    } catch {
      return false; // refused, or the process is gone
    }
  };
  if (attempt(() => holds(fs.readFileSync(`/proc/${pid}/cmdline`)))) return true;
  if (attempt(() => holds(fs.readFileSync(`/proc/${pid}/environ`)))) return true;
  const inFiles = attempt(() =>
    fs.readdirSync(`/proc/${pid}/fd`).some((n) =>
      attempt(() => fs.statSync(`/proc/${pid}/fd/${n}`).isFile() && holds(fs.readFileSync(`/proc/${pid}/fd/${n}`)))
    )
  );
  if (inFiles) return true;
  return attempt(() => {
    const maps = fs.readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n');
    const mem = fs.openSync(`/proc/${pid}/mem`, 'r');
    const chunk = Buffer.alloc(1 << 20);
    try {
      return maps.some((line) => {
        const m = /^([0-9a-f]+)-([0-9a-f]+) r/.exec(line);
        if (!m || line.includes('[vvar') || line.includes('[vsyscall')) return false;
        const end = parseInt(m[2], 16);
        for (let at = parseInt(m[1], 16); at < end; at += chunk.length - KEY.length) {
          const n = attempt(() => fs.readSync(mem, chunk, 0, Math.min(chunk.length, end - at), at));
          if (!n) return false;
          if (holds(chunk.subarray(0, n))) return true;
        }
        return false;
      });
    } finally {
      fs.closeSync(mem);
    }
  });
}

// ---- the workspace ----

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const IDLE_AGENT = 'exec /bin/sleep 60';

// Starts [tini] -> holder -> osc-entrypoint.sh -> the stub coder agent, in an own process group.
async function start({ key = KEY, agent = IDLE_AGENT, useTini = !!tini, env = {}, lib = LIB, stubs = {} } = {}) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'lskh-'));
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(bin, 'coder'), `#!/bin/bash\nDIR="${dir}"\necho ran > "$DIR/agent-ran"\n${agent}\n`, { mode: 0o755 });
  for (const [name, body] of Object.entries(stubs)) fs.writeFileSync(path.join(bin, name), body(dir), { mode: 0o755 });
  const port = await freePort();
  const command = [node, '--disable-sigusr1', HOLDER, 'bash', ENTRYPOINT];
  const argv = useTini ? [tini, '--', ...command] : command;
  const logFile = path.join(dir, 'log');
  const logFd = fs.openSync(logFile, 'w');
  const child = spawn(argv[0], argv.slice(1), {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      TINI_SUBREAPER: '1',
      CODER_AGENT_URL: 'https://coder.example.test',
      CODER_AGENT_TOKEN: 'agent-token-value',
      PORT: String(port),
      PREVIEW_PORT: String(await freePort()),
      LIIVO_LIB_DIR: lib,
      OSC_HOSTNAME: HOST,
      ...(key === null ? {} : { HANDOFF_KEY: key }),
      ...env,
    },
  });
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => {
    for (const p of tree(child.pid).reverse()) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // gone
      }
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // gone
    }
    fs.closeSync(logFd);
  });
  return { dir, home, port, pid: child.pid, exit, log: () => read(logFile) };
}

function request(port, { path: p = '/', headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { Host: HOST, ...headers }, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}
const serving = (w) => until(() => request(w.port), 'the edit proxy');
async function running(w) {
  await serving(w);
  await until(() => fs.existsSync(path.join(w.dir, 'agent-ran')), 'the agent');
}

async function session(w) {
  const token = auth.signToken(KEY_BYTES, {
    aud: 'browser',
    host: HOST,
    tenant: 'tenant',
    user: 'u1',
    instance: 'tenant-proj',
    exp: Math.floor(Date.now() / 1000) + 30,
    nonce: crypto.randomBytes(16).toString('base64url'),
  });
  const res = await request(w.port, { path: `/?__liivo=${token}` });
  assert.ok(res.status === 302, 'the handoff is accepted');
  return res.headers['set-cookie'][0].split(';')[0];
}
const openStatus = async (w, cookie) => (await request(w.port, { path: '/__liivo/open', headers: { Cookie: cookie } }))?.status;

// ---- the tests ----

test('the check finds a key that a process of this user does hold', { skip: SKIP }, async () => {
  const child = spawn('/bin/sleep', ['30'], { env: { HANDOFF_KEY: KEY }, stdio: 'ignore' });
  cleanups.push(() => child.kill('SIGKILL'));
  await until(() => cmdline(child.pid)[0] === '/bin/sleep', 'the control process');
  assert.ok(exposes(child.pid), 'the control process is found');
});

async function assertKeyUnreachable(w) {
  const pids = tree(w.pid);
  const exposed = pids.filter(exposes).length;
  assert.ok(exposed === 0, `${exposed} process(es) expose the key`);
  const holders = [holderPid(w.pid), proxyPid(w.pid), ...(tini ? [w.pid] : [])];
  for (const pid of holders) {
    assert.ok(pid, 'the process is there');
    const r = refusals(pid);
    assert.ok(r.environ && r.mem && r.fd, 'environment, memory and open files of a key holding process are refused');
  }
}

test('a valid key: project code gets it from no process, also after the edit proxy was killed and restarted, and sessions stay', { skip: SKIP }, async () => {
  const w = await start({ agent: '/bin/sleep 60 & wait' });
  await running(w);
  const cookie = await session(w);
  assert.ok((await openStatus(w, cookie)) === 302, 'the session works');
  await assertKeyUnreachable(w);

  let delay = 1;
  for (let i = 0; i < 2; i++, delay *= 2) {
    const old = proxyPid(w.pid);
    process.kill(old, 'SIGKILL');
    await until(() => w.log().includes(`preview forwarder exited (137), restarting in ${delay}s`), 'the back-off');
    await until(() => proxyPid(w.pid) && proxyPid(w.pid) !== old, 'a new edit proxy');
    await serving(w);
    assert.ok((await openStatus(w, cookie)) === 302, 'the session from before the kill works');
  }
  await assertKeyUnreachable(w);
  assert.ok(!w.log().includes(KEY), 'the key is never logged');
});

const noWarning = (log) => !log.includes('HANDOFF_KEY');
async function assertEverythingRefused(w) {
  await serving(w);
  for (const req of [{}, { path: '/__liivo/status' }, { path: '/__liivo/open' }, { headers: { Upgrade: 'websocket', Connection: 'Upgrade' } }]) {
    assert.ok((await request(w.port, req)).status === 503, 'answered 503');
  }
}

test('a valid key logs no key warning', { skip: SKIP }, async () => {
  const w = await start();
  await running(w);
  assert.ok(noWarning(w.log()), 'no warning');
});

test('a missing key: the same warning, and 503 for every request', { skip: SKIP }, async () => {
  const w = await start({ key: null });
  await assertEverythingRefused(w);
  assert.ok(
    w.log().includes('osc-entrypoint: WARNING: HANDOFF_KEY is not set (option HandoffKey): the edit proxy answers 503 to every request until the project is recreated'),
    'the warning'
  );
});

test('a malformed key: the same warning, and 503 for every request', { skip: SKIP }, async () => {
  const w = await start({ key: 'not-a-key' });
  await assertEverythingRefused(w);
  assert.ok(
    w.log().includes('osc-entrypoint: WARNING: HANDOFF_KEY is not 32 bytes of base64: the edit proxy answers 503 to every request until the project is recreated'),
    'the warning'
  );
});

test('the edit proxy starts the same way whatever is on PATH', { skip: SKIP }, async () => {
  const stub = (dir) => `#!/bin/bash\nenv >> "${dir}/stub-env"\necho "$*" >> "${dir}/stub-args"\nexit 3\n`;
  const w = await start({ stubs: { node: stub, tini: stub } });
  await running(w);
  const cookie = await session(w);
  assert.ok((await openStatus(w, cookie)) === 302, 'the real edit proxy serves');
  assert.ok(cmdline(proxyPid(w.pid))[0] === node, 'from the same copy of node as the holder');
  assert.ok(!read(path.join(w.dir, 'stub-args')).includes('preview-forwarder.js'), 'no program from PATH ran the edit proxy');
  assert.ok(!read(path.join(w.dir, 'stub-env')).includes(KEY), 'no program from PATH got the key');
});

const debuggerPortOpen = () => ['/proc/net/tcp', '/proc/net/tcp6'].some((f) => /:240D [0-9A-F]+:0000 0A/.test(read(f)));

test('a signal from the same user opens no debugger in a process that holds the key', { skip: SKIP }, async () => {
  const w = await start();
  await running(w);
  const wasOpen = debuggerPortOpen();
  const holder = holderPid(w.pid);
  const proxy = proxyPid(w.pid);
  for (const pid of new Set([w.pid, holder, proxy])) process.kill(pid, 'SIGUSR1');
  await sleep(1500);
  assert.ok(!w.log().includes('Debugger listening'), 'no debugger started');
  assert.ok(wasOpen || !debuggerPortOpen(), 'no debugger port');
  assert.ok(stat(holder) && proxyPid(w.pid) === proxy, 'both processes carry on');
});

test('exit status 2 of the edit proxy means no restart', { skip: SKIP }, async () => {
  const lib = fs.mkdtempSync(path.join('/tmp', 'lskh-lib-'));
  cleanups.push(() => fs.rmSync(lib, { recursive: true, force: true }));
  fs.writeFileSync(path.join(lib, 'preview-forwarder.js'), 'process.exit(2);\n');
  const w = await start({ lib });
  await until(() => w.log().includes('configuration error (exit 2), not restarting'), 'the message');
  await sleep(1500);
  assert.ok(!w.log().includes('restarting in'), 'not restarted');
});

test('a holder that cannot start ends with an error, and nothing else starts', { skip: SKIP }, async () => {
  const broken = fs.mkdtempSync(path.join('/tmp', 'lskh-broken-'));
  cleanups.push(() => fs.rmSync(broken, { recursive: true, force: true }));
  fs.copyFileSync(HOLDER, path.join(broken, 'key-holder.js')); // without the module it needs
  const marker = path.join(broken, 'ran');
  const env = { PATH: '/usr/bin:/bin', HANDOFF_KEY: KEY };
  for (const args of [
    [path.join(broken, 'key-holder.js'), 'touch', marker],
    [path.join(broken, 'gone.js'), 'touch', marker],
    [HOLDER, path.join(broken, 'no-such-entrypoint')],
    [HOLDER],
  ]) {
    const r = spawnSync(node, ['--disable-sigusr1', ...args], { env, encoding: 'utf8', timeout: 15000 });
    assert.ok(r.status !== 0 && r.status !== null, 'an error exit');
    assert.ok(!`${r.stdout}${r.stderr}`.includes(KEY), 'the key is not printed');
  }
  assert.ok(!fs.existsSync(marker), 'the command never ran');
});

test('the entrypoint refuses to run as a shell that was handed the key', () => {
  const r = spawnSync('bash', [ENTRYPOINT], {
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp', CODER_AGENT_URL: 'https://coder.example.test', CODER_AGENT_TOKEN: 't', HANDOFF_KEY: KEY },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ok(r.status === 1, 'exit 1');
  assert.ok(!`${r.stdout}${r.stderr}`.includes(KEY), 'the key is not printed');
});

test('a stop signal reaches the agent and the exit status is the agent\'s', { skip: SKIP }, async () => {
  const w = await start({ agent: 'trap \'echo stopped > "$DIR/stopped"; exit 7\' TERM\necho ready > "$DIR/ready"\n/bin/sleep 60 & wait' });
  await until(() => fs.existsSync(path.join(w.dir, 'ready')), 'the agent');
  process.kill(w.pid, 'SIGTERM');
  const r = await w.exit;
  assert.ok(r.code === 7, 'the agent\'s exit status');
  assert.ok(fs.existsSync(path.join(w.dir, 'stopped')), 'the agent got the signal');
});

test('an agent ended by a signal gives 128 plus the signal', { skip: SKIP }, async () => {
  const w = await start({ agent: 'kill -KILL $$' });
  const r = await w.exit;
  assert.ok(r.code === 137, 'exit 137');
});

test('under tini: orphaned processes are reaped', { skip: SKIP }, async (t) => {
  if (!tini) return t.skip('no tini on this machine (set TINI)');
  const w = await start({ agent: 'bash -c \'/bin/sleep 0.3 & echo $! > "$1"\' _ "$DIR/orphan"\nexec /bin/sleep 60' });
  const orphan = Number(await until(() => read(path.join(w.dir, 'orphan')).trim(), 'the orphan'));
  await until(() => !stat(orphan), 'the orphan to be reaped');
});

test('under tini: when the holder is killed the container\'s first process ends with an error', { skip: SKIP }, async (t) => {
  if (!tini) return t.skip('no tini on this machine (set TINI)');
  const w = await start();
  await running(w);
  process.kill(holderPid(w.pid), 'SIGKILL');
  const r = await w.exit;
  assert.ok(r.code === 137, 'tini ends with the holder\'s status');
});

test('Dockerfile.osc: tini and the holder run from root-owned mode 0111 copies, and the build checks the flag', () => {
  const d = fs.readFileSync(path.join(ROOT, 'Dockerfile.osc'), 'utf8').replace(/\\\n\s*/g, ' ');
  assert.match(d, /install -m 0111 "\$\(cat \/tmp\/node-path\)" \/usr\/local\/libexec\/liivo\/node/);
  assert.match(d, /install -m 0111 \/usr\/bin\/tini \/usr\/local\/libexec\/liivo\/tini/);
  assert.match(d, /RUN \/usr\/local\/libexec\/liivo\/tini --version\s+&& \/usr\/local\/libexec\/liivo\/node --disable-sigusr1 -e ''/);
  assert.match(
    d,
    /ENTRYPOINT \["\/usr\/local\/libexec\/liivo\/tini", "--", "\/usr\/local\/libexec\/liivo\/node", "--disable-sigusr1",\s+"\/usr\/local\/lib\/liivo\/key-holder\.js", "\/usr\/local\/bin\/osc-entrypoint\.sh"\]/
  );
  assert.match(d, /COPY [^\n]*forwarder\/key-holder\.js [^\n]*\/usr\/local\/lib\/liivo\//);
  assert.ok(!/install -m 0111[^\n]*\/home\//.test(d), 'not in the home directory');
});

test('the shipped node accepts --disable-sigusr1', () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--disable-sigusr1', '-e', '']));
});

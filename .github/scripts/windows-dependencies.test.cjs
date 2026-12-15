// Windows cases adapted from cross-spawn v7.1.2's upstream regressions:
// https://github.com/moxystudio/node-cross-spawn/blob/9bfd202a902078177b7e80d5eed4514ee6efc2d0/test/index.test.js
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { createRequire } = require('node:module');

const root = process.cwd();
const req = createRequire(path.join(root, 'package.json'));
const spawn = req('cross-spawn');
const semver = req('semver');
const lock = req('./package-lock.json');
const isWindows = process.platform === 'win32';
const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'statsig windows args '));
const echo = path.join(fixtures, 'echo.js');
fs.writeFileSync(echo, 'process.stdout.write(process.argv.slice(2).join("\\n"));');
fs.writeFileSync(path.join(fixtures, 'forward.cmd'), '@node "%~dp0\\echo.js" %*\r\n');
fs.writeFileSync(path.join(fixtures, 'first.cmd'), '@node "%~dp0\\echo.js" "%~1"\r\n');
fs.mkdirSync(path.join(fixtures, 'node_modules', '.bin'), { recursive: true });
const shim = path.join(fixtures, 'node_modules', '.bin', 'shim.cmd');
fs.writeFileSync(shim, '@node "%~dp0\\..\\..\\echo.js" %*\r\n');
const ownDir = path.join(fixtures, 'own directory');
fs.mkdirSync(ownDir);
fs.writeFileSync(path.join(ownDir, 'print-own-dir.cmd'), '@echo %~dp0\r\n');
after(() => fs.rmSync(fixtures, { recursive: true, force: true }));

function run(method, command, args = [], options = {}) {
  const opts = { ...options, forceShell: method.endsWith('-force-shell'), timeout: 10000 };
  if (method.startsWith('sync')) {
    const result = spawn.sync(command, args, { ...opts, encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) return Promise.reject(Object.assign(new Error(result.stderr || `exit ${result.status}`), result));
    return Promise.resolve(result.stdout);
  }
  // Keep spawn outside the Promise so synchronous argument rejection stays observable.
  const child = spawn(command, args, opts);
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => code === 0
      ? resolve(stdout)
      : reject(Object.assign(new Error(stderr || `exit ${code}`), { stdout, stderr, code })));
  });
}

test('all installed target copies satisfy their consumers and patched minimums', () => {
  assert.equal(req('cross-spawn/package.json').version, '7.1.2');
  let edges = 0;
  for (const [location, entry] of Object.entries(lock.packages)) {
    for (const name of ['cross-spawn', 'ws']) {
      const range = entry.dependencies?.[name];
      if (!range) continue;
      const parentReq = createRequire(path.join(root, location, 'package.json'));
      const version = parentReq(`${name}/package.json`).version;
      assert(semver.satisfies(version, range), `${location}: ${name}@${version} outside ${range}`);
      const floor = name === 'cross-spawn' ? '7.1.2' : version.startsWith('6.') ? '6.2.7' : '7.5.14';
      assert(semver.gte(version, floor));
      edges++;
    }
  }
  assert(edges > 0);
});

for (const method of ['spawn', 'sync', 'spawn-force-shell', 'sync-force-shell']) {
  const windows = (name, fn) => test(`${method}: ${name}`, { skip: !isWindows, timeout: 60000 }, fn);
  windows('preserves executable arguments, quotes, metacharacters and backslashes', async () => {
    const args = ['hello', '', 'foo bar', 'André Cruz', '()', '[]', '%!', '^<', '>&', '|;', '!=', '"f"',
      'a\\b', 'a\\"b', 'a\\\\"b', 'x\\\\" --extra', 'C:\\dir\\', 'C:\\dir\\\\', '\\\\server\\share\\'];
    assert.equal(await run(method, 'node', [echo, ...args]), args.join('\n'));
  });
  windows('preserves arguments forwarded by a batch file outside node_modules/.bin', async () => {
    const args = ['hello', 'foo bar', '%PATH%', 'x^y', 'C:\\dir\\', 'C:\\dir\\\\', 'x\\\\" --extra', '',
      '" & echo unexpected-command & "', '\\" & echo unexpected-command & \\"',
      'a"b & echo unexpected-command', '"|echo unexpected-command', '"(foo|bar>baz|foz)"'];
    assert.equal(await run(method, path.join(fixtures, 'forward.cmd'), args), args.join('\n'));
  });
  windows('preserves arguments forwarded by an npm-style .cmd shim', async () => {
    const args = ['"(foo|bar>baz|foz)"', '', 'with spaces', 'C:\\dir\\'];
    assert.equal(await run(method, shim, args), args.join('\n'));
  });
  windows('preserves quoted first-argument batch forwarding', async () => {
    for (const arg of ['hello', 'foo bar', 'a&b', '%PATH%', '!PATH!', 'x^y', 'C:\\dir\\', '"quoted"',
      '" & echo unexpected-command & "', '"|echo unexpected-command']) {
      assert.equal(await run(method, path.join(fixtures, 'first.cmd'), [arg]), arg);
    }
  });
  windows('does not execute an extra command through ambiguous batch names', async () => {
    const env = { ...process.env, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const cases = [
      ['"forward.cmd"', true], ['"forward"', true], ['"forward.cmd', true], ['forward.cmd"', true],
      ['for"wa"rd.cmd', true], ['forward.cmd ', false], ['forward.cmd.', false],
      ['forward.cmd\t', false], ['forward.cmd extra', false], ['forward extra', false],
      ['forward\textra', false], ['forward,extra', false], ['forward;extra', false], ['forward=extra', false],
      ['forward', true],
    ];
    for (const [command, mustRun] of cases) {
      for (const payload of ['"&echo unexpected-command', '" & echo unexpected-command & "']) {
        let stdout;
        try { stdout = await run(method, command, [payload], { cwd: fixtures, env }); }
        catch (error) {
          if (mustRun) throw error;
          stdout = error.stdout || '';
        }
        assert.doesNotMatch(stdout, /^unexpected-command/m);
        if (mustRun) assert.equal(stdout, payload);
      }
    }
  });
  windows('keeps percent and delayed-expansion environment references literal', async () => {
    const env = { ...process.env, 'CROSS_SPAWN_CHECK^': '"&echo unexpected-command', CROSS_SPAWN_CHECK: 'expanded' };
    const args = ['%CROSS_SPAWN_CHECK%', '"%CROSS_SPAWN_CHECK%"', '!CROSS_SPAWN_CHECK!'];
    assert.equal(await run(method, 'node', [echo, ...args], { env }), args.join('\n'));
    assert.equal(await run(method, path.join(fixtures, 'forward.cmd'), args, { env }), args.join('\n'));
  });
  windows('rejects line breaks in batch-file arguments', () => {
    for (const command of [shim, path.join(fixtures, 'forward.cmd')]) {
      for (const arg of ['first\nsecond', 'first\rsecond']) {
        assert.throws(() => run(method, command, [arg]), TypeError);
      }
    }
  });
  windows('PATH-discovered batch file retains its own directory (Gradle regression)', async () => {
    const pathKey = req('path-key')();
    const env = { ...process.env, [pathKey]: ownDir + path.delimiter + process.env[pathKey] };
    const stdout = await run(method, 'print-own-dir', [], { cwd: fixtures, env });
    assert.equal(stdout.trim().toLowerCase(), (ownDir + path.sep).toLowerCase());
  });
}

for (const location of Object.keys(lock.packages).filter(p => /(^|\/)node_modules\/ws$/.test(p))) {
  for (const stalled of [false, true]) {
    test(`${location}: ${stalled ? 'bounds stalled automatic pong responses' : 'echo and automatic pong'}`, { timeout: 15000 }, async () => {
      const WebSocket = req(path.join(root, location));
      const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
      const sockets = new Set();
      server.on('connection', socket => {
        sockets.add(socket);
        socket.on('message', data => socket.send(data));
      });
      let client;
      try {
        await once(server, 'listening');
        const connected = once(server, 'connection');
        client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
        await once(client, 'open');
        const [peer] = await connected;
        if (!stalled) {
          const echoed = once(client, 'message');
          client.send('windows-dependency-check');
          assert.equal((await echoed)[0].toString(), 'windows-dependency-check');
          const pong = once(client, 'pong');
          client.ping('ping-check');
          assert.equal((await pong)[0].toString(), 'ping-check');
        } else {
          let pending = 0;
          client.pong = () => { pending++; };
          const closed = new Promise(resolve => {
            const timer = setTimeout(() => resolve(false), 5000);
            client.once('close', () => { clearTimeout(timer); resolve(true); });
          });
          for (let i = 0; i < 61; i++) peer.ping('bounded-probe');
          assert(await closed, `connection stayed open with ${pending} pending responses`);
          assert.equal(pending, 60);
        }
      } finally {
        client?.terminate();
        for (const socket of sockets) socket.terminate();
        await new Promise(resolve => server.close(resolve));
      }
    });
  }
}

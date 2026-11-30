import { afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

let root;
let hooks;
let current;
let installed;
const live = { delays: {}, puts: [], slow: false, phaseReads: 0 };
const buildText = [];

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'dsh-tunnel-startup-'));
  const proxyFixture = pathToFileURL(path.join(root, 'http-proxy.mjs')).href;
  await writeFile(new URL(proxyFixture), 'export {};');
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === '@deepseek-ai/dsh-http-proxy'
        ? { url: proxyFixture, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  mock.module('../lib/mihomo.js', {
    namedExports: {
      DATA_DIR: root,
      LEGACY_DATA_DIR: path.join(root, 'legacy'),
      CORE_VERSION: 'fixture',
      buildConfig: (_nodes, options) => { buildText.push(options); return { text: 'fixture', group: 'DSH-TUNNEL' }; },
      coreFetch: async (_port, _secret, resource, options = {}) => {
        if (options.method === 'PUT') {
          live.puts.push(JSON.parse(options.body).name);
          return {};
        }
        const match = resource.match(/^\/proxies\/(.+)\/delay\?/);
        if (!match) return {};
        const name = decodeURIComponent(match[1]);
        if (live.slow) {
          await new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
        }
        const delay = live.delays[name];
        if (delay instanceof Error) throw delay;
        return { delay };
      },
      ensureCore: async () => process.execPath,
      ensureGeodata: async () => [],
      geodataStatus: () => true,
      allocatePorts: async () => ({ mixedPort: 32123, apiPort: 32124 }),
      readCoreLog: async () => '',
      removeConfig: async () => {},
      resolveCorePath: () => process.execPath,
      waitForCore: async () => ({ version: 'fixture' }),
      waitForGroup: async () => ({}),
      writeConfig: async () => {},
      testConfig: async () => ({ ok: true, problems: [], raw: '' }),
      describeCoreProblem: () => '',
      makeConfigRunner: () => async () => {},
    },
  });
  mock.module('../lib/resolve.js', {
    namedExports: {
      describePinned: () => '',
      pinIpv6OnlyServers: async (_nodes, hosts) => ({ hosts, pinned: [] }),
    },
  });
  mock.module('@deepseek-ai/dsh-http-proxy', {
    namedExports: {
      installProxyFromEnvironment: async () => { installed += 1; return async () => { installed -= 1; }; },
    },
  });
  current = await import('../index.js');
});

afterEach(async () => {
  await live.dispose?.();
  live.dispose = null;
});

async function boot({ autoConnect = true, nodes, delays = {}, slow = false } = {}) {
  installed = 0;
  live.puts = [];
  live.delays = delays;
  live.slow = slow;
  live.phaseReads = 0;
  const entries = nodes ?? [
    { name: 'slow', type: 'ss', server: '1.1.1.1', port: 443 },
    { name: 'fast', type: 'ss', server: '1.1.1.2', port: 443 },
    { name: 'failed', type: 'ss', server: '1.1.1.3', port: 443 },
    { name: 'direct', type: 'direct' },
  ];
  await writeFile(path.join(root, 'state.json'), JSON.stringify({ nodes: entries, selected: 'slow', autoConnect }));
  const disposers = [];
  let registered;
  current.apply({
    logger: { warn() {}, info() {} },
    effect(factory) {
      const dispose = factory();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    webServer: { register: () => () => {} },
    connection: { requestRejection: () => undefined },
    tools: { register: (tool) => { registered = tool; return () => {}; } },
    subprocess: {
      spawn() {
        return {
          done: new Promise(() => {}),
          terminate() {},
          waitForExit: async () => {},
        };
      },
    },
  });
  live.dispose = async () => {
    for (const dispose of disposers.reverse()) await dispose();
  };
  return registered;
}

async function until(check) {
  const started = Date.now();
  while (!await check()) {
    if (Date.now() - started > 3000) throw new Error('fixture did not settle');
    await new Promise(setImmediate);
  }
}

function execute(tool, action, extra = {}) {
  return tool.execute({ action, ...extra }, { signal: new AbortController().signal });
}

test('启动先测速再接管代理，选择最快成功节点并保存', async () => {
  const tool = await boot({ delays: { slow: 250, fast: 25, failed: new Error('timeout') } });
  await until(() => installed === 1);
  const saved = JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8'));
  assert.equal(saved.selected, 'fast');
  assert.equal(saved.autoConnect, true);
  assert.equal(live.puts.at(-1), 'fast');
  const result = await execute(tool, 'status');
  assert.match(result.message, /已连接/);
  assert.match(result.message, /fast/);
});

test('全部测速失败时保持未连接且不注入代理', async () => {
  const tool = await boot({ delays: { slow: 0, fast: null, failed: new Error('offline') } });
  await until(async () => (await execute(tool, 'status')).message.includes('测速未找到可用节点'));
  assert.equal(installed, 0);
});

test('关闭启动开关后不启动内核，手动测速连接仍可使用', async () => {
  const tool = await boot({ autoConnect: false, delays: { slow: 90, fast: 12 } });
  await execute(tool, 'status');
  await new Promise(setImmediate);
  assert.equal(installed, 0);
  await execute(tool, 'autoConnect');
  assert.equal(installed, 1);
  assert.equal(live.puts.at(-1), 'fast');
  await execute(tool, 'setAutoConnect', { enabled: true });
  const saved = JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8'));
  assert.equal(saved.autoConnect, true);
});

test('启动测速进行中断开可立即取消且不接管代理', async () => {
  const tool = await boot({ slow: true });
  await until(() => live.puts.length > 0);
  const result = await execute(tool, 'disconnect');
  assert.match(result.message, /未连接/);
  await new Promise(setImmediate);
  assert.equal(installed, 0);
  assert.doesNotMatch((await execute(tool, 'status')).message, /测速未找到/);
});

test('已连接时重新测速全部失败会保留原有可用连接', async () => {
  const tool = await boot({ delays: { slow: 95, fast: 18 } });
  await until(() => installed === 1);
  live.delays = {};
  await assert.rejects(execute(tool, 'autoConnect'), /测速未找到可用节点/);
  assert.equal(installed, 1);
  assert.match((await execute(tool, 'status')).message, /已连接/);
});

test('拒收无效启动开关值', async () => {
  const tool = await boot({ autoConnect: false });
  await assert.rejects(execute(tool, 'setAutoConnect', { enabled: 'yes' }), /布尔值/);
});

test.after(async () => {
  hooks?.deregister();
  if (root) await rm(root, { recursive: true, force: true });
});

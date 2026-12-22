'use strict'
/**
 * v1.15.x：服务端「启动即失败、自报发现新版」源自动追更的规则层测试
 *
 * 覆盖：服务端 status=failed + error/updateAlert 自报新版 → 复用 _followUpdateTips 护栏入库，
 * 版本没更高 / 名字不符 / 私网 IP / 去重 / 配置关闭都不盲目入库。
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)
const NODE = process.execPath

const { Store } = require(CORE('store'))
const { Hunter, checkUpdateTipContentIdentity } = require(CORE('hunter'))

let pass = 0, fail = 0
const fails = []
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; fails.push(name + (extra ? '  :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}

function src (name, version) {
  return '/**\n * @name ' + name + '\n * @version ' + version + '\n */\n' +
    'globalThis.lx={EVENT_NAMES:{request:"request"},on(){},request(){}};\n'
}
function res (body, ct) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  return {
    res: {
      ok: true, status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? (ct || 'application/javascript') : null) },
      arrayBuffer: async () => buf,
      text: async () => buf.toString('utf8')
    },
    url: '', mirror: 'stub', attempts: []
  }
}

/** 子进程跑测试，注入 fake net（crawlFetch + resolveHostIps），避免污染主进程 require.cache */
function runCase (opts) {
  const script = `
    const path = require('path')
    const ROOT = ${JSON.stringify(ROOT)}
    const CORE = (n) => path.join(ROOT, 'src', 'core', n)
    const netPath = require.resolve(CORE('net'))
    const netReal = require(netPath)
    const fetched = []
    const fakeNet = Object.assign({}, netReal, {
      crawlFetch: async (url, o) => { fetched.push(String(url)); return (${opts.fetchBody})(String(url)) },
      resolveHostIps: async (host) => (${JSON.stringify(opts.ips || {})})[host] || { ok: false, ips: [] }
    })
    require.cache[netPath] = { id: netPath, filename: netPath, loaded: true, exports: fakeNet }
    const { Hunter } = require(CORE('hunter'))
    const { Store } = require(CORE('store'))
    const os = require('os'), fs = require('fs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-failedsrc-'))
    const store = new Store(dir)
    store.db.sources = ${JSON.stringify(opts.entries || {})}
    if (${JSON.stringify(opts.config || {})}) store.config = Object.assign({}, store.config, ${JSON.stringify(opts.config || {})})
    const h = Object.create(Hunter.prototype)
    h.store = store
    h.emit = () => {}
    h.logs = []
    h.log = (m, mod, level) => { h.logs.push({ msg: String(m), mod, level }) }
    h.job = { running: false, cancel: false, progress: {}, step: '' }
    h.batchId = 'failedsrc-test'
    h._active = () => ({ adapter: { list: async () => ${JSON.stringify(opts.serverList || [])}, baseUrl: () => 'https://lx.example.com' }, acct: { id: 'acct1' }, type: 'lxserver' })
    ;(async () => {
      for (let r = 0; r < ${Number(opts.rounds || 1)}; r++) {
        await h._followFailedSourceUpdate(${JSON.stringify(opts.cfg || {})})
      }
      const out = {
        sources: store.db.sources,
        fetched,
        logs: h.logs.map(x => x.msg)
      }
      process.stdout.write('__RESULT__' + JSON.stringify(out) + '__END__')
    })().catch(e => { process.stdout.write('__ERROR__' + String(e && e.stack || e) + '__END__') })
  `
  const tmp = path.join(os.tmpdir(), 'lxh-failedsrc-case-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.js')
  fs.writeFileSync(tmp, script)
  try {
    const cp = require('child_process')
    const r = cp.spawnSync(NODE, [tmp], { encoding: 'utf8', timeout: 30000, cwd: ROOT })
    const s = String(r.stdout || '')
    const m = s.match(/__RESULT__([\s\S]*?)__END__/)
    if (m) return JSON.parse(m[1])
    const em = s.match(/__ERROR__([\s\S]*?)__END__/)
    throw new Error('case failed: ' + (em ? em[1] : (r.stderr || r.error || r.status)))
  } finally {
    try { fs.unlinkSync(tmp) } catch (e) {}
  }
}

function entry (extra) {
  return Object.assign({
    id: 'cq', lxName: '长青SVIP音源', scriptName: '长青SVIP音源', name: '长青SVIP音源',
    scriptVersion: '1.2.0', status: 'ok', usable: false, deprecated: false,
    apiHosts: ['api.example.com'], updateTips: []
  }, extra || {})
}
function failedServer (extra) {
  return Object.assign({
    id: 'srv-cq', name: '长青SVIP音源', status: 'failed', enabled: true,
    error: '发现新版本 v1.3.0，请更新后使用',
    updateAlert: { updateUrl: 'https://cdn.example.com/lx/changqing-v1.3.0.js', log: '发现新版本 v1.3.0' }
  }, extra || {})
}
const added = (o) => Object.keys(o.sources || {}).filter(k => String(k).indexOf('updateurl::') === 0)

async function main () {
  console.log('\n=== ① failed 源 + updateAlert 指向更高版本同名脚本 → 入库且 verified ===')
  {
    const o = runCase({
      entries: { cq: entry() },
      serverList: [failedServer()],
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(src('长青SVIP音源', '1.3.0'))}), text: async () => ${JSON.stringify(src('长青SVIP音源', '1.3.0'))} }, url: u, attempts: [] })`
    })
    const ids = added(o)
    ok('新版脚本入库', ids.length === 1, JSON.stringify(Object.keys(o.sources || {})))
    ok('updateTipVerified=true', ids.length === 1 && o.sources[ids[0]].updateTipVerified === true)
    ok('版本记为 1.3.0', ids.length === 1 && o.sources[ids[0]].scriptVersion === '1.3.0')
    ok('独立账本记了去重键', Array.isArray(o.sources.cq.failedSourceUpdateUrls) && o.sources.cq.failedSourceUpdateUrls.length === 1,
      JSON.stringify(o.sources.cq.failedSourceUpdateUrls))
    ok('只下载一次', o.fetched.length === 1, JSON.stringify(o.fetched))
    ok('临时 tip 没污染 updateTips', (o.sources.cq.updateTips || []).length === 0, JSON.stringify(o.sources.cq.updateTips))
  }

  console.log('\n=== ② 版本没更高 → 不入 ===')
  {
    // 用库里没有的 hash（改一个字节）避免命中 dupExisting「内容已在库」分支：
    // 身份校验要求版本严格更高，同版本应拒绝、不写账本、下轮可重试。
    const sameVer = src('长青SVIP音源', '1.2.0').replace(' */', ' * 变更标记：伪造不同 hash\n */')
    const o = runCase({
      entries: { cq: entry() }, serverList: [failedServer()],
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(sameVer)}), text: async () => ${JSON.stringify(sameVer)} }, url: u, attempts: [] })`
    })
    ok('同版本不入', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
    ok('去重账本为空（下轮可重试）', (o.sources.cq.failedSourceUpdateUrls || []).length === 0,
      JSON.stringify(o.sources.cq.failedSourceUpdateUrls))
  }

  console.log('\n=== ③ 名字不符 → 不入 ===')
  {
    const o = runCase({
      entries: { cq: entry() }, serverList: [failedServer()],
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(src('别的音源', '9.9.9'))}), text: async () => ${JSON.stringify(src('别的音源', '9.9.9'))} }, url: u, attempts: [] })`
    })
    ok('身份不符不入', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
  }

  console.log('\n=== ④ 私网 IP → 不入 ===')
  {
    const o = runCase({
      entries: { cq: entry() }, serverList: [failedServer()],
      ips: { 'cdn.example.com': { ok: true, ips: ['10.0.0.99'] } },
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(src('长青SVIP音源', '1.3.0'))}), text: async () => ${JSON.stringify(src('长青SVIP音源', '1.3.0'))} }, url: u, attempts: [] })`
    })
    ok('解析到私网不入', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
    ok('没下载（DNS 闸门在下载前）', o.fetched.length === 0, JSON.stringify(o.fetched))
  }

  console.log('\n=== ⑤ 去重：已跟进的 updateUrl 下一轮不再下载 ===')
  {
    const e = entry({ failedSourceUpdateUrls: ['srv-cq::https://cdn.example.com/lx/changqing-v1.3.0.js'] })
    const o = runCase({
      entries: { cq: e }, serverList: [failedServer()],
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(src('长青SVIP音源', '1.3.0'))}), text: async () => ${JSON.stringify(src('长青SVIP音源', '1.3.0'))} }, url: u, attempts: [] })`
    })
    ok('已跟进不再下载', o.fetched.length === 0, JSON.stringify(o.fetched))
    ok('不重复入库', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
  }

  console.log('\n=== ⑥ 配置 off → 零下载 ===')
  {
    const o = runCase({
      entries: { cq: entry() }, serverList: [failedServer()],
      config: { autoFollowFailedSourceUpdate: false }, cfg: { autoFollowFailedSourceUpdate: false },
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: {}, arrayBuffer: async () => Buffer.from(''), text: async () => '' }, url: u, attempts: [] })`
    })
    ok('配置关零下载', o.fetched.length === 0, JSON.stringify(o.fetched))
    ok('配置关不入库', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
  }

  console.log('\n=== ⑦ 红线交叉核对：误报源（花瓣源/SVIP音源）指向长青 v1.3.0 → 身份校验挡住，绝不误采 ===')
  {
    const chq = src('长青SVIP音源', '1.3.0')
    const mk = (name, ver) => ({ lxName: name, scriptName: name, name, scriptVersion: ver,
      code: src(name, ver || '1.0.0') })
    for (const [label, ver] of [
      ['花瓣源（原netease，电脑版亲测有用)', 'v2.0.0.beta5'],
      ['花瓣源（原netease，电脑版亲测有用）', 'v2.0.0.beta5'],
      ['SVIP音源', '']
    ]) {
      const r = checkUpdateTipContentIdentity(mk(label, ver), chq, {
        url: 'https://www.yuque.com/kejichangqing/qi42gn/gmnk4ayambra3x5m', hostKnown: false })
      ok('身份校验拒绝「' + label + '」←长青 v1.3.0', r.ok === false && r.identityMatch === false,
        'ok=' + r.ok + ' identityMatch=' + r.identityMatch)
    }
    // 对照：真同源必须仍放行，确认校验不是"一律拒"
    const good = checkUpdateTipContentIdentity(mk('长青SVIP音源', '1.2.0'), chq, { url: 'https://a/x.js', hostKnown: false })
    ok('对照：真同源长青SVIP音源仍放行', good.ok === true && good.verified === true)
  }

  console.log('\n=== ⑧ 端到端：SVIP音源误报跑 3 轮 → 不入库、只请求 1 次（冷却生效，不刷请求）===')
  {
    const yuque = 'https://www.yuque.com/kejichangqing/qi42gn/gmnk4ayambra3x5m'
    const srv = { id: 'srv-svip', name: 'SVIP音源', status: 'failed', enabled: true,
      error: '发现新版本 v1.3.0，请更新后使用', updateAlert: { updateUrl: yuque, log: '发现新版本 v1.3.0' } }
    const localEntry = Object.assign(entry(), {
      id: 'svip', lxName: 'SVIP音源', scriptName: 'SVIP音源', name: 'SVIP音源',
      scriptVersion: '', code: src('SVIP音源', '1.0.0')
    })
    const o = runCase({
      entries: { svip: localEntry }, serverList: [srv], rounds: 3,
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'text/html' : null }, arrayBuffer: async () => Buffer.from('<html><body>no matching source</body></html>'), text: async () => '<html><body>no matching source</body></html>' }, url: u, attempts: [] })`
    })
    ok('SVIP音源误报不入库', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
    ok('3 轮只请求 1 次（冷却生效）', o.fetched.length === 1, JSON.stringify(o.fetched))
    ok('独立账本不写（误报不算成功）', (o.sources.svip.failedSourceUpdateUrls || []).length === 0,
      JSON.stringify(o.sources.svip.failedSourceUpdateUrls))
  }

  console.log('\n=== ⑧b 端到端：花瓣源（完整名）误报指向长青 v1.3.0 脚本 → 不入库 ===')
  {
    const url = 'https://cdn.example.com/lx/changqing-v1.3.0.js'
    const name = '花瓣源（原netease，电脑版亲测有用)'
    const srv = { id: 'srv-hb', name, status: 'failed', enabled: true,
      error: '发现新版本 v1.3.0，请更新后使用', updateAlert: { updateUrl: url, log: '发现新版本 v1.3.0' } }
    const localEntry = Object.assign(entry(), {
      id: 'hb', lxName: name, scriptName: name, name, scriptVersion: 'v2.0.0.beta5',
      code: src(name, 'v2.0.0.beta5')
    })
    // 下载内容是长青 v1.3.0（真脚本），但名字对不上花瓣源 → 身份校验硬拒
    const o = runCase({
      entries: { hb: localEntry }, serverList: [srv], rounds: 3,
      fetchBody: `(u) => ({ res: { ok: true, status: 200, headers: { get: (k) => k === 'content-type' ? 'application/javascript' : null }, arrayBuffer: async () => Buffer.from(${JSON.stringify(src('长青SVIP音源', '1.3.0'))}), text: async () => ${JSON.stringify(src('长青SVIP音源', '1.3.0'))} }, url: u, attempts: [] })`
    })
    ok('花瓣源误报不入库（长青脚本没盖过来）', added(o).length === 0, JSON.stringify(Object.keys(o.sources || {})))
    ok('3 轮只请求 1 次（冷却生效）', o.fetched.length === 1, JSON.stringify(o.fetched))
  }

  console.log('\n' + (fail ? '✗' : '✓') + ' failed-source-update: PASS ' + pass + ' / FAIL ' + fail)
  if (fail) {
    console.log('\n失败项：')
    for (const f of fails) console.log('  - ' + f)
  }
  process.exitCode = fail ? 1 : 0
}
main().catch(e => { console.error(e); process.exitCode = 1 })

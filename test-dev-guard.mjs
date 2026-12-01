import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import {
  apply,
  isFrontendScope,
  parseDevServerCommand,
  resolveDevServerPort,
  isLocalPortListening,
  checkDevServerPortGuard,
} from './index.js'

test('isFrontendScope matches frontend files/dirs and ignores backend-only scopes', () => {
  assert.equal(isFrontendScope('user-web/src/views/PracticeView.vue'), true)
  assert.equal(isFrontendScope('src/components/Button.tsx, styles.css'), true)
  assert.equal(isFrontendScope('admin-web'), true)
  assert.equal(isFrontendScope('D:\\projects\\1120AIstudy\\user-web'), true)

  assert.equal(isFrontendScope('server/ruoyi-modules/ruoyi-toefl/ToeflQuestionController.java'), false)
  assert.equal(isFrontendScope('sql/V3__init.sql'), false)
  assert.equal(isFrontendScope(''), false)
})

test('parseDevServerCommand detects dev servers and ignores builds/tests/restarts', () => {
  const c1 = parseDevServerCommand('pnpm -C user-web dev')
  assert.ok(c1)
  assert.equal(c1.kind, 'pm-dev')
  assert.equal(c1.scriptName, 'dev')
  assert.equal(c1.targetDir, 'user-web')

  const c2 = parseDevServerCommand('npm run dev')
  assert.ok(c2)
  assert.equal(c2.kind, 'pm-dev')
  assert.equal(c2.scriptName, 'dev')

  const c3 = parseDevServerCommand('npx vite --port 7273')
  assert.ok(c3)
  assert.equal(c3.kind, 'vite')
  assert.equal(c3.explicitPort, 7273)

  const c4 = parseDevServerCommand('npx next dev -p 3100')
  assert.ok(c4)
  assert.equal(c4.kind, 'next')
  assert.equal(c4.explicitPort, 3100)

  const c5 = parseDevServerCommand('.\\scripts\\start-web.ps1')
  assert.ok(c5)
  assert.equal(c5.kind, 'start-web')

  const c6 = parseDevServerCommand('cd admin-web && pnpm dev')
  assert.ok(c6)
  assert.equal(c6.targetDir, 'admin-web')

  const c7 = parseDevServerCommand('$env:PORT=7273; pnpm dev')
  assert.ok(c7)
  assert.equal(c7.explicitPort, 7273)

  // Negative cases
  assert.equal(parseDevServerCommand('pnpm -C user-web build'), null)
  assert.equal(parseDevServerCommand('vite build'), null)
  assert.equal(parseDevServerCommand('pnpm test'), null)
  assert.equal(parseDevServerCommand('curl http://localhost:5173'), null)
  assert.equal(parseDevServerCommand('Stop-Process -Name node; pnpm dev'), null)
  assert.equal(parseDevServerCommand('cat scripts/start-web.ps1'), null)
})

test('resolveDevServerPort respects CLI -> project config -> single framework default', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-port-test-'))
  try {
    const userWeb = path.join(tmpDir, 'user-web')
    const adminWeb = path.join(tmpDir, 'admin-web')
    const customWeb = path.join(tmpDir, 'custom-web')
    const bareDir = path.join(tmpDir, 'bare')
    fs.mkdirSync(path.join(userWeb, 'scripts'), { recursive: true })
    fs.mkdirSync(adminWeb, { recursive: true })
    fs.mkdirSync(customWeb, { recursive: true })
    fs.mkdirSync(bareDir, { recursive: true })

    fs.writeFileSync(
      path.join(userWeb, 'vite.config.ts'),
      'export default { server: { port: Number(process.env.PORT) || 7273 } }\n',
    )
    fs.writeFileSync(
      path.join(userWeb, 'package.json'),
      JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '^8.0.0' } }),
    )
    fs.writeFileSync(
      path.join(userWeb, 'scripts', 'start-web.ps1'),
      'pnpm -C . dev --port 7273\n',
    )

    fs.writeFileSync(
      path.join(adminWeb, 'package.json'),
      JSON.stringify({ scripts: { dev: 'vite --port 7280' }, devDependencies: { vite: '^7.0.0' } }),
    )

    fs.writeFileSync(
      path.join(customWeb, 'package.json'),
      JSON.stringify({ scripts: { dev: 'node server.js' } }),
    )

    // 1. CLI overrides config
    const rCli = resolveDevServerPort(parseDevServerCommand('pnpm -C user-web dev --port 9999'), tmpDir)
    assert.deepEqual(rCli, { port: 9999, source: 'cli' })

    // 2. Config from vite.config.ts
    const rViteCfg = resolveDevServerPort(parseDevServerCommand('pnpm -C user-web dev'), tmpDir)
    assert.deepEqual(rViteCfg, { port: 7273, source: 'config' })

    // 3. Config from package.json dev script
    const rPkgCfg = resolveDevServerPort(parseDevServerCommand('pnpm -C admin-web dev'), tmpDir)
    assert.deepEqual(rPkgCfg, { port: 7280, source: 'config' })

    // 4. Config from start-web.ps1
    const rStartWeb = resolveDevServerPort(parseDevServerCommand('.\\scripts\\start-web.ps1'), userWeb)
    assert.deepEqual(rStartWeb, { port: 7273, source: 'config' })

    // 5. Bare vite falls back to 5173
    const rDef = resolveDevServerPort(parseDevServerCommand('vite'), bareDir)
    assert.deepEqual(rDef, { port: 5173, source: 'default' })

    // 6. Unknown custom dev script without framework/port fails open (null)
    const rUnknown = resolveDevServerPort(parseDevServerCommand('pnpm dev'), customWeb)
    assert.equal(rUnknown, null)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('checkDevServerPortGuard blocks live LISTEN port, allows free port & excluded sessions', async () => {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port: livePort } = srv.address()

  // Reserve and immediately release another ephemeral port for free-port test
  const tmpSrv = net.createServer()
  await new Promise((resolve) => tmpSrv.listen(0, '127.0.0.1', resolve))
  const { port: freePort } = tmpSrv.address()
  await new Promise((resolve) => tmpSrv.close(resolve))

  try {
    assert.equal(await isLocalPortListening(livePort), true)
    assert.equal(await isLocalPortListening(freePort), false)

    // Blocks active port with clear non-dogmatic guidance
    const denyReason = await checkDevServerPortGuard({
      name: 'pwsh',
      arguments: { command: `pnpm dev --port ${livePort}` },
      agent: { id: 'main', session: { header: { cwd: 'D:/projects/1120AIstudy' } } },
    })
    assert.match(denyReason, /LISTEN/)
    assert.match(denyReason, new RegExp(`--port`))
    assert.match(denyReason, new RegExp(String(livePort)))

    // Allows free port
    const freeOk = await checkDevServerPortGuard({
      name: 'pwsh',
      arguments: { command: `pnpm dev --port ${freePort}` },
      agent: { id: 'main', session: { header: { cwd: 'D:/projects/1120AIstudy' } } },
    })
    assert.equal(freeOk, '')

    // Excluded sessions (qq-chat / excludedPaths) bypass guard
    const qqBypass = await checkDevServerPortGuard({
      name: 'pwsh',
      arguments: { command: `pnpm dev --port ${livePort}` },
      agent: { id: 'main', session: { header: { agentPreset: 'qq-chat', cwd: 'D:/projects/1120AIstudy' } } },
    })
    assert.equal(qqBypass, '')

    const pathBypass = await checkDevServerPortGuard(
      {
        name: 'bash',
        arguments: { command: `pnpm dev --port ${livePort}` },
        agent: { id: 'main', session: { header: { cwd: 'D:/custom/excluded' } } },
      },
      ['D:/custom/excluded'],
    )
    assert.equal(pathBypass, '')
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }

  // After close, original port is allowed again
  const afterClose = await checkDevServerPortGuard({
    name: 'pwsh',
    arguments: { command: `pnpm dev --port ${livePort}` },
    agent: { id: 'main', session: { header: { cwd: 'D:/projects/1120AIstudy' } } },
  })
  assert.equal(afterClose, '')
})

test('apply() emits P0 visual rules in all 3 prompt modes, crew_order frontend only, and wires pre-execute', async () => {
  const hooks = new Map()
  const registeredTools = new Map()
  const systemPrompts = []
  const ctx = {
    on(evt, fn) {
      if (!hooks.has(evt)) hooks.set(evt, [])
      hooks.get(evt).push(fn)
    },
    effect(fn) {
      const res = fn()
      if (res) systemPrompts.push(res)
    },
    get() { return null },
    tools: { register(t) { registeredTools.set(t.name, t) } },
    agentDefaultModel: { saveSelection: async () => {} },
    systemPrompt: { section(s) { systemPrompts.push(s); return s } },
  }

  // Test all 3 prompt modes
  for (const cfg of [
    { main: 'magpie/basalt/IQ3_S', workers: '{"w1":"deepseek-official/deepseek-flash"}', soloMain: true, localBoost: true },
    { main: 'magpie/basalt/IQ3_S', workers: '{"w1":"deepseek-official/deepseek-flash"}', soloMain: false, localBoost: true },
    { main: 'magpie/basalt/IQ3_S', workers: '{"w1":"deepseek-official/deepseek-flash"}', soloMain: false, localBoost: false },
  ]) {
    systemPrompts.length = 0
    apply(ctx, cfg)
    const promptSection = systemPrompts.find((s) => s && s.name === 'ai-crew')
    assert.ok(promptSection)
    assert.match(promptSection.text, /impeccable shot/)
    assert.match(promptSection.text, /\$env:TEMP\\dsh-shot/)
    assert.match(promptSection.text, /\$env:TEMP\\dsh-tmp/)
    assert.match(promptSection.text, /read_image/)
    assert.match(promptSection.text, /相对工作区根目录路径/)
    assert.match(promptSection.text, /先拼 1 张网格预览图/)
    assert.doesNotMatch(promptSection.text, /自动.*git commit/i)
  }

  const orderTool = registeredTools.get('crew_order')
  const feOrder = await orderTool.execute({
    title: 'M3-T04',
    goal: 'Build practice page',
    scope: 'user-web/src/views/PracticeView.vue',
    acceptance: 'pnpm -C user-web build',
  })
  assert.match(feOrder, /视觉验收（前端整包收尾 1 次）/)
  assert.match(feOrder, /impeccable shot/)
  assert.match(feOrder, /\$env:TEMP\\dsh-shot/)
  assert.match(feOrder, /\$env:TEMP\\dsh-tmp/)

  const beOrder = await orderTool.execute({
    title: 'M3-T05',
    goal: 'Submit answer endpoint',
    scope: 'server/ruoyi-modules/ruoyi-toefl/ToeflQuestionController.java',
    acceptance: 'mvn package',
  })
  assert.doesNotMatch(beOrder, /视觉验收/)
  assert.match(beOrder, /\$env:TEMP\\dsh-tmp/)

  // Verify live pre-execute hook intercepts bound port
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  try {
    const preExecList = hooks.get('tools/pre-execute') || []
    const lastPreExec = preExecList[preExecList.length - 1]
    const decision = await lastPreExec(
      {
        name: 'pwsh',
        arguments: { command: `pnpm dev --port ${port}` },
        agent: { id: 'main', session: { header: { cwd: 'D:/projects/1120AIstudy' } } },
      },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /LISTEN/)
  } finally {
    await new Promise((resolve) => srv.close(resolve))
  }
})

test('followOuterMain defaults to true: skips saveSelection overwrite and follows root model/selection', async () => {
  const hooks = new Map()
  const registeredTools = new Map()
  let saveCalls = 0
  const makeCtx = () => ({
    on(evt, fn) {
      if (!hooks.has(evt)) hooks.set(evt, [])
      hooks.get(evt).push(fn)
    },
    effect(fn) { fn() },
    get() { return null },
    tools: { register(t) { registeredTools.set(t.name, t) } },
    agentDefaultModel: {
      saveSelection: async () => { saveCalls += 1 },
    },
    systemPrompt: { section(s) { return s } },
  })

  // 1. Default followOuterMain (undefined / true) must NOT overwrite outer default model
  saveCalls = 0
  hooks.clear()
  registeredTools.clear()
  apply(makeCtx(), { main: 'magpie/basalt/IQ3_S', workers: '{"w1":"deepseek-official/deepseek-flash"}', soloMain: false })
  assert.equal(saveCalls, 0)

  // Emit root session model/selection switching to deepseek-official/deepseek-flash
  const onEvent = (hooks.get('session/event') || [])[0]
  assert.ok(onEvent)
  onEvent(
    { id: 'root-1', session: { header: { id: 'root-1', delegationDepth: 0, cwd: 'D:/projects/1120AIstudy' } } },
    { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' } },
  )

  const modelRouteTool = registeredTools.get('model_route')
  assert.ok(modelRouteTool)
  const routed = JSON.parse(await modelRouteTool.execute({ task: 'design' }))
  assert.equal(routed.target, 'main')
  assert.deepEqual(routed.route, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })

  // 2. Manual followOuterMain: false preserves legacy startup saveSelection behavior and fixed main
  saveCalls = 0
  hooks.clear()
  registeredTools.clear()
  apply(makeCtx(), { main: 'magpie/basalt/IQ3_S', followOuterMain: false, workers: '{}', soloMain: false })
  assert.equal(saveCalls, 1)
  const fixedRoute = JSON.parse(await registeredTools.get('model_route').execute({ task: 'design' }))
  assert.deepEqual(fixedRoute.route, { provider: 'magpie', model: 'basalt/IQ3_S' })
})


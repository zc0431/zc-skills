// #1135 长任务心跳观察器测试：detached watcher 周期写 boot log、stop() 收摊、
// 默认落点派生（LOG_ROOT 日目录 heartbeat-<AGENT_ID>.md）。
// spawnSync 阻塞事件循环，进程内 timer 不 fire——心跳只能旁路进程，这是本实现的根由。
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHeartbeat, heartbeatTarget } from './lib.mjs'

const withTemp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('startHeartbeat (#1135)', () => {
  test('watcher 周期追加心跳行，stop() 后停止增长', async () => {
    await withTemp(async (dir) => {
      const target = join(dir, 'hb.log')
      const h = startHeartbeat('测试装配', { intervalMs: 150, logFile: target })
      try {
        // watcher 启动后 ~1s 内应至少落 1 行心跳
        await new Promise((r) => setTimeout(r, 900))
        const after = readFileSync(target, 'utf8')
        assert.match(after, /心跳: 测试装配 已 \d+s/)
      } finally { h.stop() }
      const count = readFileSync(target, 'utf8').split('\n').filter((l) => l.includes('心跳:')).length
      await new Promise((r) => setTimeout(r, 700))
      const count2 = readFileSync(target, 'utf8').split('\n').filter((l) => l.includes('心跳:')).length
      assert.ok(count2 >= count, '已有行不消失')
      assert.ok(count2 <= count + 1, `stop() 后不再增长（count=${count} count2=${count2}）`)
    })
  })

  test('显式 logFile 缺省时走 heartbeatTarget(LOG_ROOT) 派生', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-'))
    try {
      const target = heartbeatTarget(dir, { agentId: 'ag-x', now: new Date('2026-08-29T00:00:00Z') })
      assert.ok(target.includes(join('2026-08-29', 'heartbeat-ag-x.md')))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('无 LOG_ROOT 且无 logFile 时安全空转（不抛、stop 幂等）', () => {
    const saved = process.env.LOG_ROOT
    delete process.env.LOG_ROOT
    try {
      const h = startHeartbeat('x', {})
      h.stop(); h.stop()
      assert.ok(true)
    } finally { process.env.LOG_ROOT = saved }
  })
})

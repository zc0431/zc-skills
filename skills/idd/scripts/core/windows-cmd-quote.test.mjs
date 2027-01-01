import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './lib.mjs'

test('Windows .cmd: 含空格的 shim 路径可解析并执行', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cmd-space-'))
  try {
    const spaced = join(dir, 'with space')
    mkdirSync(spaced)
    const stub = join(spaced, 'echo-args.mjs')
    const shim = join(spaced, 'gh.cmd')
    writeFileSync(stub, "console.log(JSON.stringify(process.argv.slice(2)))\n")
    writeFileSync(shim, `@echo off\r\nnode "${stub}" %*\r\n`)
    const result = run(shim, ['api', '--jq', 'x | @json'], { allowFail: true })
    assert.equal(result.ok, true, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim()), ['api', '--jq', 'x | @json'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Windows .cmd: 保留管道、百分号、空参数与嵌入引号', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cmd-quote-'))
  try {
    const stub = join(dir, 'echo-args.mjs')
    const shim = join(dir, 'gh.cmd')
    writeFileSync(stub, "console.log(JSON.stringify(process.argv.slice(2)))\n")
    writeFileSync(shim, `@echo off\r\nnode "${stub}" %*\r\n`)
    const result = run(shim, ['api', '--jq', '.[] | @json', '%USERPROFILE%', '', 'a"b'], { allowFail: true })
    assert.equal(result.ok, true, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim()), ['api', '--jq', '.[] | @json', '%USERPROFILE%', '', 'a"b'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, project, target, fingerprint, validate, wave, review, open } from '../lib/trial/state.mjs'

test('project scope rejects paths outside project and protected files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-topic-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'code.mjs'), 'export const ok = true')
  const real = await realpath(root)
  assert.equal(project(root), real)
  assert.equal(target(real, 'code.mjs').file, 'code.mjs')
  assert.throws(() => target(real, '../secret.txt'), /越出项目/)
  assert.throws(() => target(real, '.env'), /受保护的路径/)
  assert.throws(() => project(join(root, 'missing')), /ENOENT/)
})

test('topic routing reuses aliases and blocks duplicate or unknown responsibilities', () => {
  const state = { topics: [] }
  const first = validate(state, [{ topic: '订单管理', create: true, aliases: ['订单'], task: '修复金额' }], false)
  state.topics.push({ name: first[0].topic, aliases: first[0].aliases })
  const followup = validate(state, [{ topic: '订单', task: '添加覆盖用例' }], false)
  assert.equal(followup[0].create, false)
  assert.throws(() => validate(state, [{ topic: '订单管理', create: true, task: '重复创建' }], false), /已存在/)
  assert.throws(() => validate(state, [{ topic: '新事项', task: '创建责任' }], false), /create=true/)
  assert.throws(() => validate(state, [{ topic: '新事项', create: true, task: '编辑', edit: true }], false), /只读/)
})

test('parallel waves require explicit independent, disjoint file scopes', () => {
  const jobs = [
    { independent: true, files: ['a.mjs'] },
    { independent: true, files: ['b.mjs'] },
    { independent: true, files: ['c.mjs'] },
    { independent: true, files: ['d.mjs'] },
  ]
  assert.equal(wave(jobs).length, 3)
  assert.equal(wave([{ ...jobs[0] }, { ...jobs[0] }]).length, 1)
  assert.equal(wave([{ ...jobs[0] }, { independent: false, files: ['b.mjs'] }]).length, 1)
})

test('ledger persists project topic and write review fingerprints', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-topic-ledger-'))
  const directory = join(parent, 'project')
  await mkdir(directory)
  const root = await realpath(directory)
  t.after(() => rm(parent, { recursive: true, force: true }))
  const file = join(root, 'code.mjs')
  await writeFile(file, 'after')
  const ledger = join(root, 'data.sqlite')
  const db = open(ledger, root)
  const run = { requestId: 'request-123', jobs: [{ writes: [{ file: 'code.mjs', after: fingerprint(file) }] }] }
  db.state.topics.push({ name: '代码', aliases: [] })
  db.save(run)
  assert.equal(review(root, run)[0].matchesReceipt, true)
  db.close()
  const reopened = open(ledger, root)
  assert.equal(reopened.get('run:request-123').requestId, run.requestId)
  assert.equal(reopened.state.topics[0].name, '代码')
  reopened.close()
})

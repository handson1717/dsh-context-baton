import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { createMemoryFolder } from '../lib/writer.js'

test('createMemoryFolder 支持父目录尚不存在时递归创建多级目录', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dmm-parent-'))
  try {
    const parent = path.join(tmp, 'a', 'b', 'memories')
    const r1 = await createMemoryFolder(parent, '新建子目录')
    assert.equal(r1.created, true)
    await fsp.access(path.join(r1.dir, 'logs'))
    await fsp.access(path.join(r1.dir, 'HANDOFF.md'))
    const r2 = await createMemoryFolder(parent, '新建子目录')
    assert.equal(r2.created, false)
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
})

import { expect, test } from '@playwright/test'
import type { DownloadManager } from '../src/main/download/downloadManager'
import { AutoScheduler } from '../src/main/groups/autoScheduler'
import type { GroupStore } from '../src/main/groups/groupStore'
import type { NetworkMonitor } from '../src/main/network/interfaces'
import type { GroupInfo } from '../src/shared/types'

// Switching a group to Manual starts its waiting files, with stand-ins for the download manager
// and the group store: no app and no network.

const group = {
  id: 'g',
  mode: 'manual',
  rule: 'general',
  destinationDir: '/tmp',
  interfaceIds: ['a'],
  pinned: [],
  pending: ['one', 'two', 'three'].map((id) => ({ id, request: { interfaceIds: ['a'] } }))
} as unknown as GroupInfo

function setUp(onStart: (scheduler: AutoScheduler, count: number) => void = () => {}): {
  scheduler: AutoScheduler
  started: string[]
  paused: string[]
} {
  const started: string[] = []
  const paused: string[] = []
  const manager = {
    start: async () => {
      const id = `d${started.length + 1}`
      started.push(id)
      onStart(scheduler, started.length)
      return id
    },
    pause: async (id: string) => void paused.push(id)
  } as unknown as DownloadManager
  const store = {
    removePending: () => {},
    movePin: () => {},
    failPending: () => {}
  } as unknown as GroupStore
  const scheduler = new AutoScheduler(manager, store, {} as NetworkMonitor)
  return { scheduler, started, paused }
}

test('a paused group switched to Manual starts its waiting files @smoke', async () => {
  const { scheduler, started, paused } = setUp()
  scheduler.deactivate('g')
  await scheduler.startPending(group)
  expect(started).toEqual(['d1', 'd2', 'd3'])
  expect(paused).toEqual([])
})

test('a group paused while its files start stops there @smoke', async () => {
  const { scheduler, started, paused } = setUp((running, count) => {
    if (count === 2) running.deactivate('g')
  })
  await scheduler.startPending(group)
  expect(started).toEqual(['d1', 'd2'])
  expect(paused).toEqual(['d2'])
})

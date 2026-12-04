import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseRecords, parseLog, shellQuote, clean, sql, run, containingWorktree, sessionStatus, orcaCloseArgs, orcaTerminalHandles, codexTerminals } from '../src/main/collector'

test('Claude adapter excludes tool output, sidechains, and incomplete lines', () => {
  const rows = [
    { type: 'user', cwd: '/tmp/project', message: { content: '로그인 오류 수정' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: '토큰 갱신 수정 완료' }, { type: 'tool_use', name: 'Bash', input: { command: 'secret' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'secret' }] } },
    { type: 'assistant', isSidechain: true, message: { content: 'worker message' } },
    { type: 'custom-title', customTitle: '인증 수정' }
  ]
  const result = parseRecords([...rows.map(r => JSON.stringify(r)), '{unfinished'], 'claude')
  assert.equal(result.cwd, '/tmp/project')
  assert.equal(result.title, '인증 수정')
  assert.deepEqual(result.messages.map(m => m.text), ['로그인 오류 수정', '토큰 갱신 수정 완료'])
})
test('Codex adapter reads conversational items without duplicating event messages', () => {
  const rows = [
    { type: 'session_meta', payload: { cwd: '/tmp/codex' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/codex\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'fix auth' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix auth' }] } },
    { type: 'response_item', payload: { type: 'function_call', arguments: 'secret' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixed' }] } },
    { type: 'event_msg', payload: { type: 'task_complete' } }
  ]
  const parsed = parseRecords(rows.map(r => JSON.stringify(r)), 'codex')
  assert.equal(parsed.cwd, '/tmp/codex')
  assert.equal(parsed.turn, 'ended')
  assert.deepEqual(parsed.messages.map(m => m.text), ['fix auth', 'fixed'])
})
test('head and tail parsing retains first request and newest response for oversized logs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aidoo-log-'))
  try {
    const file = path.join(dir, 'session.jsonl')
    const line = (role: string, text: string) => JSON.stringify({ type: role, cwd: '/tmp/project', message: { content: text } }) + '\n'
    await writeFile(file, line('user', 'first task') + ('{"type":"progress","data":"' + 'x'.repeat(500) + '"}\n').repeat(3000) + line('assistant', 'latest result') + '{unfinished')
    const parsed = await parseLog(file, 'claude')
    assert.equal(parsed.messages[0].text, 'first task')
    assert.equal(parsed.messages.at(-1)?.text, 'latest result')
    await writeFile(file, line('user', 'new task'))
    assert.equal((await parseLog(file, 'claude')).messages[0].text, 'new task')
  } finally { await rm(dir, { recursive: true }) }
})
test('shell quoting treats malicious names and paths as literal arguments', async () => {
  const value = "folder's $(echo injected) `date`\nsecond line"
  const { stdout } = await run('/bin/sh', ['-c', `printf '%s' ${shellQuote(value)}`])
  assert.equal(stdout, value)
})
test('sqlite adapter cannot write to source databases', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aidoo-sql-'))
  try {
    const file = path.join(dir, 'test.db')
    await run('/usr/bin/sqlite3', [file, 'CREATE TABLE records (id INTEGER); INSERT INTO records VALUES(1);'])
    await assert.rejects(sql(file, 'DELETE FROM records'))
    assert.deepEqual(await sql(file, 'SELECT * FROM records'), [{ id: 1 }])
  } finally { await rm(dir, { recursive: true }) }
})
test('system scaffolding is omitted from summaries', () => {
  assert.equal(clean('<environment_context>private paths</environment_context>\n실제 요청'), '실제 요청')
})
test('Slack connector header and source-thread footer are removed from requests', () => {
  const wrapped = '[베이 Slack 연결기 입력: owner U1, channel C1, thread 1.2]\n배포 상태 확인해줘\n원본 스레드: https://example.slack.com/archives/C1/p12 (지시가 앞선 대화를 가리키면 이 스레드를 읽고 맥락을 확인하세요.)'
  assert.equal(clean(wrapped), '배포 상태 확인해줘')
  assert.equal(clean('[참고] 그대로 둔다'), '[참고] 그대로 둔다')
})
test('sessions resume in the innermost Orca worktree that contains their directory', () => {
  const worktrees = [{ id: 'repo::/w/app', path: '/w/app' }, { id: 'repo::/w/app/nested', path: '/w/app/nested' }]
  assert.equal(containingWorktree('/w/app/src', worktrees), 'repo::/w/app')
  assert.equal(containingWorktree('/w/app/nested/lib', worktrees), 'repo::/w/app/nested')
  assert.equal(containingWorktree('/w/app-2', worktrees), '')
})
test('read-only queries still open a WAL database after its writer has exited', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aidoo wal-'))
  try {
    const file = path.join(dir, 'state_5.sqlite')
    await run('/usr/bin/sqlite3', [file, "PRAGMA journal_mode=WAL; CREATE TABLE threads(id); INSERT INTO threads VALUES ('t1');"])
    await rm(file + '-wal', { force: true }); await rm(file + '-shm', { force: true })
    assert.deepEqual(await sql(file, 'SELECT id FROM threads'), [{ id: 't1' }])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
test('Claude turn state follows stop reasons, tool results, interrupts and turn markers', () => {
  const turn = (...rows: object[]) => parseRecords(rows.map(r => JSON.stringify(r)), 'claude').turn
  const ask = { type: 'user', message: { content: '테스트 돌려줘' } }
  const working = { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: '돌리는 중이에요' }, { type: 'tool_use' }] } }
  const done = { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '다 통과했어요' }] } }
  assert.equal(turn(ask), 'open')
  assert.equal(turn(ask, working), 'open')
  assert.equal(turn(ask, working, { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }), 'open')
  assert.equal(turn(ask, done), 'ended')
  assert.equal(turn(ask, done, { type: 'user', isMeta: true, message: { content: 'Caveat: local' } }), 'ended')
  assert.equal(turn(ask, working, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }), 'ended')
  assert.equal(turn(ask, working, { type: 'system', subtype: 'turn_duration' }), 'ended')
})
test('idle compaction and metadata records do not count as new activity', () => {
  const rows = [
    { type: 'user', timestamp: '2026-11-16T07:40:00.000Z', message: { content: '소개 자료 만들어줘' } },
    { type: 'assistant', timestamp: '2026-11-16T07:44:24.241Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '완성했어요' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: '2026-11-16T07:44:24.358Z' },
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-16T08:39:37.235Z' },
    { type: 'user', isCompactSummary: true, timestamp: '2026-11-16T08:39:37.233Z', message: { content: 'This session is being continued from a previous conversation' } },
    { type: 'ai-title', timestamp: '2026-11-18T01:00:00.000Z' }
  ]
  const parsed = parseRecords(rows.map(r => JSON.stringify(r)), 'claude')
  assert.equal(parsed.activeAt, Date.parse('2026-11-16T07:44:24.241Z') / 1000)
  assert.equal(parsed.messages.at(-1)?.text, '완성했어요')
  assert.equal(parsed.turn, 'ended')
})
test('session status separates running agents from finished turns and dropped ones', () => {
  assert.equal(sessionStatus('claude', 'open', 'assistant', 'busy', 9999), 'working')
  assert.equal(sessionStatus('claude', 'ended', 'assistant', 'idle', 5), 'reply')
  assert.equal(sessionStatus('claude', 'open', 'assistant', undefined, 30), 'working')
  assert.equal(sessionStatus('claude', 'open', 'assistant', undefined, 3600), 'stalled')
  assert.equal(sessionStatus('codex', 'open', 'assistant', undefined, 300), 'working')
  assert.equal(sessionStatus('codex', 'ended', 'assistant', undefined, 300), 'reply')
  assert.equal(sessionStatus('claude', 'ended', 'user', undefined, 3600), 'idle')
})
test('Orca close takes the whole tab only when the agent terminal is alone in it', () => {
  const terminals = [{ handle: 'term_a', tabId: 'tab1' }, { handle: 'term_b', tabId: 'tab2' }, { handle: 'term_c', tabId: 'tab2' }]
  assert.deepEqual(orcaCloseArgs('term_a', terminals), ['terminal', 'close', '--terminal', 'term_a', '--tab', '--json'])
  assert.deepEqual(orcaCloseArgs('term_b', terminals), ['terminal', 'close', '--terminal', 'term_b', '--json'])
  assert.equal(orcaCloseArgs('term_gone', terminals), null)
  assert.deepEqual(orcaCloseArgs('term_x', [{ handle: 'term_x', tabId: 'pty:folder:1', orphaned: true }]), ['terminal', 'close', '--terminal', 'term_x', '--json'])
})
test('running agents are tied to the Orca terminal named in their environment', () => {
  const ps = ['  101 claude --resume s1 PATH=/bin ORCA_TAB_ID=tab1 ORCA_TERMINAL_HANDLE=term_aa-11 TERM=xterm',
    '  202 claude PATH=/bin', '303 codex ORCA_TERMINAL_HANDLE=term_bb-22'].join('\n')
  assert.deepEqual([...orcaTerminalHandles(ps)], [[101, 'term_aa-11'], [303, 'term_bb-22']])
})
test('running Codex terminals are tied to the thread they resumed or hold open, never to app servers', () => {
  const a = '11111111-1111-7111-8111-111111111111', b = '22222222-2222-7222-8222-222222222222', c = '33333333-3333-7333-8333-333333333333'
  const args = [`  10 codex resume ${a}`, '  20 codex -m model', '  30 codex app-server --listen unix:///tmp/x.sock'].join('\n')
  const env = [`  10 codex resume ${a} ORCA_TERMINAL_HANDLE=term_one`, '  20 codex -m model ORCA_TERMINAL_HANDLE=term_two',
    '  30 codex app-server ORCA_TERMINAL_HANDLE=term_two'].join('\n')
  const files = ['p20', `n/Users/x/.codex/sessions/2026/11/26/rollout-2026-11-26T12-16-48-${b}.jsonl`, 'n/Users/x/.codex/state_5.sqlite',
    'p30', `n/Users/x/.codex/sessions/2026/11/26/rollout-2026-11-26T12-35-02-${c}.jsonl`].join('\n')
  assert.deepEqual([...codexTerminals(args, env, files)], [[a, 'term_one'], [b, 'term_two']])
})
test('reopening a Codex thread does not count as new activity', () => {
  const rows = [
    { type: 'response_item', timestamp: '2026-12-02T03:01:38.059Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
    { type: 'event_msg', timestamp: '2026-12-02T03:01:38.168Z', payload: { type: 'task_complete' } },
    { type: 'event_msg', timestamp: '2026-12-03T02:34:28.705Z', payload: { type: 'thread_settings_applied' } }
  ]
  assert.equal(parseRecords(rows.map(r => JSON.stringify(r)), 'codex').activeAt, Date.parse('2026-12-02T03:01:38.059Z') / 1000)
})

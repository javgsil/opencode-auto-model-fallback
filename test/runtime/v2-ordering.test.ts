import { expect, test } from 'bun:test'
import { createFallbackSetup, type V2Context } from '../../src/runtime/v2'

const model = (id: string) => ({ providerID: id === 'x' ? 'q' : 'p', id })
const error = { type: 'provider.overloaded', message: 'overloaded', status: 503 }
const failed = (s: string, id: number, cause = error) => ({
	type: 'session.execution.failed', id: `evt_${id}`, created: id, durable: { seq: id }, data: { sessionID: s, error: cause }
})
const retry = (s: string, id: number, attempt = 1, messageID = 'msg_prior') => ({
	...failed(s, id), type: 'session.retry.scheduled', data: { ...failed(s, id).data, assistantMessageID: messageID, attempt, at: id + 1000 }
})
const deferred = () => Promise.withResolvers<void>()

type Session = V2Context['session']
async function rig(options: {
	beforeSwitch?: Session['switchModel']
	interrupt?: Session['interrupt']
	chain?: unknown[]
	enabled?: boolean
	now?: () => number
	quotaSeconds?: number
} = {}) {
	const hooks = new Map<string, Parameters<Session['hook']>[1]>()
	const calls: string[] = []
	const queue: { event: unknown; after: () => void }[] = []
	let wake = deferred()
	let signal: AbortSignal | undefined
	const fire = (name: string, event: unknown) => hooks.get(name)?.(event)
	const context = (s: string, id: string) => fire('context', { sessionID: s, agent: 'build', model: model(id) })
	const prompt = (s: string, text: string, id = `msg_${s}`) => fire('prompt', { sessionID: s, messageID: id, prompt: { text } })
	const active = new Map<string, string>()
	const dispose = await createFallbackSetup({
		location: { directory: process.cwd() },
		agent: { list: async () => ({ data: [] }) },
		session: {
			hook: async (name, handler) => { hooks.set(name, handler); return { dispose: () => { hooks.delete(name) } } },
			interrupt: async input => {
				calls.push(`interrupt:${input.sessionID}`)
				return options.interrupt ? options.interrupt(input) : { interrupted: true }
			},
			switchModel: async input => {
				calls.push(`switch:${input.sessionID}:${input.model.id}`)
				await options.beforeSwitch?.(input)
				active.set(input.sessionID, input.model.id)
			},
			prompt: async input => {
				calls.push(`send:${input.sessionID}:${input.text}`)
				await prompt(input.sessionID, input.text)
				await context(input.sessionID, active.get(input.sessionID)!)
			}
		},
		event: { subscribe: async function* (options) {
			signal = options?.signal
			signal?.addEventListener('abort', () => wake.resolve(), { once: true })
			while (!signal?.aborted) {
				const item = queue.shift()
				if (item) { yield item.event; item.after() }
				else { await wake.promise; wake = deferred() }
			}
		} }
	}, { now: options.now, configLoader: { env: () => '/agent-fallback.json', homedir: () => process.env.HOME!, exists: () => true,
		read: () => JSON.stringify({ enabled: options.enabled ?? true, default: options.chain ?? ['p/a', 'p/b', 'q/x'],
			pools: { p: 'shared' }, cooldownSeconds: { poolUnavailable: 0, rateLimit: 0, quota: options.quotaSeconds ?? 60 } }) } })()
	return { calls, dispose, prompt, context, hooks, aborted: () => signal?.aborted,
		start: async (s: string, id = 'a') => { await prompt(s, `request ${s}`); await context(s, id) },
		emit: (event: unknown) => { const done = deferred(); queue.push({ event, after: done.resolve }); wake.resolve(); return done.promise } }
}

test('S1/S2 distinct terminal failures with the same error type advance the chain once per execution', async () => {
	const r = await rig()
	try {
		await r.start('a')
		await r.emit(failed('a', 1)); await r.emit(failed('a', 1))
		expect(r.calls).toEqual(['switch:a:b', 'send:a:request a'])
		await r.emit(failed('a', 2)); await r.emit(failed('a', 3))
		expect(r.calls).toEqual(['switch:a:b', 'send:a:request a', 'switch:a:x', 'send:a:request a'])
	} finally { await r.dispose() }
})

test('S1/S2 a late terminal twin of a scheduled retry does not fail the newly selected model', async () => {
	// The old execution ended before interrupt arrived, so its terminal event is queued.
	const r = await rig({ interrupt: async () => ({ interrupted: false }) })
	try {
		await r.start('a'); await r.emit(retry('a', 1)); await r.emit(failed('a', 2))
		expect(r.calls).toEqual(['interrupt:a', 'switch:a:b', 'send:a:request a'])
	} finally { await r.dispose() }
})

test('S1/S2 an interleaved newer prompt supersedes a resend waiting on switchModel', async () => {
	const began = deferred(); const release = deferred()
	const r = await rig({ beforeSwitch: async () => { began.resolve(); await release.promise } })
	try {
		await r.start('a'); const pending = r.emit(failed('a', 1)); await began.promise
		await r.prompt('a', 'new request', 'msg_new'); await r.context('a', 'a')
		release.resolve(); await pending
		expect(r.calls).toEqual(['switch:a:b'])
	} finally { release.resolve(); await r.dispose() }
})

test('S1/S2 an unrelated session can take over while the first session is waiting', async () => {
	const began = deferred(); const release = deferred()
	const r = await rig({ beforeSwitch: async x => { if (x.sessionID === 'a') { began.resolve(); await release.promise } } })
	try {
		await r.start('a'); await r.start('b')
		const a = r.emit(failed('a', 1)); await began.promise
		const b = r.emit(retry('b', 2))
		await Bun.sleep(25)
		const whileBlocked = r.calls.slice()
		release.resolve(); await Promise.all([a, b])
		expect(whileBlocked).toContain('interrupt:b')
		expect(r.calls).toContain('send:b:request b')
	} finally { release.resolve(); await r.dispose() }
})

test('S1/S2 unload aborts the stream and prevents in-flight switch from sending a prompt', async () => {
	const began = deferred(); const release = deferred()
	const r = await rig({ beforeSwitch: async () => { began.resolve(); await release.promise } })
	await r.start('a'); const pending = r.emit(failed('a', 1)); await began.promise
	const unload = r.dispose(); release.resolve(); await Promise.all([pending, unload])
	expect(r.aborted()).toBe(true); expect(r.hooks.size).toBe(0)
	expect(r.calls).toEqual(['switch:a:b'])
})

test('S1/S2 retry takeover recovers when a later attempt uses the same assistant ID', async () => {
	let successful = false
	const r = await rig({ interrupt: async () => { if (!successful) throw Error('temporary failure'); return { interrupted: true } } })
	try {
		await r.start('a'); await r.emit(retry('a', 1, 1)); successful = true; await r.emit(retry('a', 2, 2))
		expect(r.calls).toEqual(['interrupt:a', 'interrupt:a', 'switch:a:b', 'send:a:request a'])
	} finally { await r.dispose() }
})

test('S1/S2 quota cools sibling models across sessions without mixing payloads or looping', async () => {
	const r = await rig({ chain: ['p/a', 'p/b', 'q/x', 'q/x'] })
	try {
		await r.start('a'); await r.start('b', 'start')
		await r.emit(failed('a', 1, { type: 'quota', message: 'quota exceeded', status: 402 }))
		await r.emit(failed('b', 2, { type: 'rate', message: 'rate limit', status: 429 }))
		for (let id = 3; id < 15; id++) await r.emit(retry('a', id, id, `msg_${id}`))
		expect(r.calls.filter(x => x.startsWith('switch:') || x.startsWith('send:'))).toEqual([
			'switch:a:x', 'send:a:request a', 'switch:b:x', 'send:b:request b'
		])
	} finally { await r.dispose() }
})

test('S1/S2 quota expiry reopens the pool without falling back on bad input', async () => {
	let now = 5_000
	const r = await rig({ now: () => now, quotaSeconds: 1 })
	try {
		await r.emit(null); await r.emit({ type: 'session.execution.failed', data: {} })
		await r.start('first'); await r.emit(failed('first', 1, { type: 'quota', message: 'quota exceeded', status: 402 }))
		now += 999
		await r.start('second'); await r.emit(failed('second', 2, { type: 'invalid', message: 'bad request', status: 400 }))
		expect(r.calls).toEqual(['switch:first:x', 'send:first:request first'])
		now++
		await r.start('third'); await r.emit(failed('third', 3))
		expect(r.calls).toEqual(['switch:first:x', 'send:first:request first', 'switch:third:b', 'send:third:request third'])
	} finally { await r.dispose() }
})

test('S1/S2 empty, disabled and already-exhausted chains do not enqueue new prompts', async () => {
	for (const options of [{ chain: [] }, { enabled: false }, { chain: ['p/a'] }]) {
		const r = await rig(options)
		try {
			await r.start('s'); await r.emit(failed('s', 1)); await r.emit(failed('s', 2))
			expect(r.calls).toEqual([])
		} finally { await r.dispose() }
	}
})

test('B2: old execution succeeded before takeover; do not swallow the new model failure', async () => {
	const r = await rig({ interrupt: async () => ({ interrupted: false }) })
	try {
		await r.start('a')
		await r.emit(retry('a', 1))
		await r.emit({ ...failed('a', 2), type: 'session.execution.succeeded', data: { sessionID: 'a' } })
		await r.emit({ ...failed('a', 3), type: 'session.step.started', data: { sessionID: 'a', assistantMessageID: 'msg_new', agent: 'build', model: model('b'), started: 3 } })
		await r.emit(failed('a', 4))
		expect(r.calls).toEqual(['interrupt:a', 'switch:a:b', 'send:a:request a', 'switch:a:x', 'send:a:request a'])
	} finally { await r.dispose() }
})

test('B3: a distinct user message with identical text supersedes a pending switch', async () => {
	const began = deferred(); const release = deferred()
	const r = await rig({ beforeSwitch: async () => { began.resolve(); await release.promise } })
	try {
		await r.start('a'); const pending = r.emit(failed('a', 1)); await began.promise
		await r.prompt('a', 'request a', 'msg_distinct_user_message'); await r.context('a', 'a')
		release.resolve(); await pending
		expect(r.calls).toEqual(['switch:a:b'])
	} finally { release.resolve(); await r.dispose() }
})

test('R4: an exhausted retry leaves the host retry loop alone', async () => {
	const r = await rig({ chain: ['p/a'] })
	try {
		await r.start('a')
		await r.emit(retry('a', 1))
		expect(r.calls).toEqual([])
	} finally { await r.dispose() }
})

test('R4: a rejected fallback switch advances to the next configured entry', async () => {
	const r = await rig({ beforeSwitch: async input => { if (input.model.id === 'b') throw Error('switch refused') } })
	try {
		await r.start('a')
		await r.emit(failed('a', 1))
		expect(r.calls).toEqual(['switch:a:b', 'switch:a:x', 'send:a:request a'])
	} finally { await r.dispose() }
})

test('R4: a stale retry queued behind a pending switch does not touch the new request', async () => {
	const began = deferred(); const release = deferred()
	const r = await rig({ beforeSwitch: async input => { if (input.model.id === 'b') { began.resolve(); await release.promise } } })
	try {
		await r.start('a')
		const pending = r.emit(failed('a', 1))
		await began.promise
		const stale = r.emit(retry('a', 2))
		await stale
		await r.prompt('a', 'new request', 'msg_new')
		await r.context('a', 'a')
		release.resolve()
		await pending
		await Bun.sleep(25)
		expect(r.calls).toEqual(['switch:a:b'])
	} finally { release.resolve(); await r.dispose() }
})

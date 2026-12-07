import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import plugin from '../../src/index'

/**
 * V2 port behaviour tests. The fake context records hook registrations and
 * simulates the public event stream, so every assertion goes through the
 * default export's `setup` — the same entrypoint OpenCode loads.
 */

type Registration = { dispose: () => Promise<void> | void }
type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const scratch = mkdtempSync(join(tmpdir(), 'agent-fallback-v2-'))
const configPath = join(scratch, 'agent-fallback.json')
const originalEnv = process.env.OPENCODE_AGENT_FALLBACK_CONFIG

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, ms = 1500): Promise<void> {
	const started = Date.now()
	while (!predicate()) {
		if (Date.now() - started > ms) throw new Error('condition not reached before timeout')
		await sleep(5)
	}
}

type Calls = {
	switchModel: Array<{ sessionID: string; model: { providerID: string; id: string; variant?: string } }>
	prompt: Array<{ sessionID: string; id?: string; text: string; files?: readonly unknown[] }>
	interrupt: Array<{ sessionID: string; resume?: boolean }>
}

type Rig = {
	hooks: Map<string, (event: unknown) => unknown>
	registrations: Registration[]
	calls: Calls
	logs: Array<{ level: LogLevel; line: string }>
	agents: Array<{ id?: string; name?: string }>
	setup: () => Promise<() => Promise<void>>
	cleanup: () => Promise<void>
	fire: (name: string, event: unknown) => Promise<void>
	emit: (event: unknown) => void
	waitFor: (predicate: () => boolean, ms?: number) => Promise<void>
}

function makeRig(config: unknown): Rig {
	writeFileSync(configPath, JSON.stringify(config), 'utf8')
	process.env.OPENCODE_AGENT_FALLBACK_CONFIG = configPath

	const hooks = new Map<string, (event: unknown) => unknown>()
	const registrations: Registration[] = []
	const calls: Calls = { switchModel: [], prompt: [], interrupt: [] }
	const logs: Array<{ level: LogLevel; line: string }> = []
	const agents = [
		{ id: 'coder', name: 'coder' },
		{ id: 'build', name: 'build' }
	]

	const queue: unknown[] = []
	let ended = false
	let wake: (() => void) | undefined
	let signal: AbortSignal | undefined
	const pull = (): Promise<IteratorResult<unknown>> => {
		if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
		if (ended || signal?.aborted) return Promise.resolve({ value: undefined, done: true })
		return new Promise<IteratorResult<unknown>>((resolve) => {
			wake = () => {
				if (queue.length > 0) resolve({ value: queue.shift(), done: false })
				else resolve({ value: undefined, done: true })
			}
		})
	}
	const emit = (event: unknown): void => {
		queue.push(event)
		const resume = wake
		wake = undefined
		resume?.()
	}

	const ctx = {
		location: { directory: '/tmp/agent-fallback-project', project: { id: 'p' } },
		agent: {
			list: async () => ({ data: agents })
		},
		session: {
			hook: async (name: string, callback: (event: unknown) => unknown) => {
				hooks.set(name, callback)
				const registration: Registration = {
					dispose: async () => {
						if (hooks.get(name) === callback) hooks.delete(name)
					}
				}
				registrations.push(registration)
				return registration
			},
			switchModel: async (input: Calls['switchModel'][number]) => {
				calls.switchModel.push(input)
			},
			switchAgent: async () => undefined,
			prompt: async (input: Calls['prompt'][number]) => {
				calls.prompt.push(input)
				return {}
			},
			interrupt: async (input: Calls['interrupt'][number]) => {
				calls.interrupt.push(input)
				return { interrupted: true }
			}
		},
		event: {
			subscribe: (options?: { signal?: AbortSignal }) => {
				signal = options?.signal
				signal?.addEventListener('abort', () => {
					ended = true
					const resume = wake
					wake = undefined
					resume?.()
				})
				return { [Symbol.asyncIterator]: () => ({ next: pull }) }
			}
		}
	}

	const original = { debug: console.debug, info: console.info, warn: console.warn, error: console.error }
	const capture =
		(level: LogLevel, write: (...args: unknown[]) => void) =>
		(...args: unknown[]): void => {
			logs.push({ level, line: args.map(String).join(' ') })
			write(...args)
		}
	console.debug = capture('debug', original.debug)
	console.info = capture('info', original.info)
	console.warn = capture('warn', original.warn)
	console.error = capture('error', original.error)

	let dispose: (() => Promise<void>) | undefined
	const rig: Rig = {
		hooks,
		registrations,
		calls,
		logs,
		agents,
		setup: async () => {
			const entry = plugin as unknown as { setup?: (context: unknown) => Promise<() => Promise<void>> }
			if (typeof entry.setup !== 'function') throw new Error('default export has no V2 setup')
			dispose = await entry.setup(ctx)
			return dispose
		},
		cleanup: async () => {
			await dispose?.()
			dispose = undefined
			console.debug = original.debug
			console.info = original.info
			console.warn = original.warn
			console.error = original.error
		},
		fire: async (name, event) => {
			const callback = hooks.get(name)
			if (callback === undefined) throw new Error(`hook ${name} was not registered`)
			await callback(event)
		},
		emit,
		waitFor
	}
	return rig
}

let rig: Rig | undefined

afterEach(async () => {
	await rig?.cleanup()
	rig = undefined
})

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true })
	if (originalEnv === undefined) delete process.env.OPENCODE_AGENT_FALLBACK_CONFIG
	else process.env.OPENCODE_AGENT_FALLBACK_CONFIG = originalEnv
})

const baseChain = ['prov/m1', 'prov/m2', 'other/m3']

async function start(config: unknown): Promise<Rig> {
	rig = makeRig(config)
	await rig.setup()
	return rig
}

async function captureRequest(target: Rig, sessionID = 's1', agent = 'coder'): Promise<void> {
	await target.fire('prompt', {
		sessionID,
		messageID: `user-${sessionID}`,
		prompt: { text: 'please fix the bug', files: [] }
	})
	await target.fire('context', {
		sessionID,
		agent,
		model: { providerID: 'prov', id: 'm1', variant: 'fast' }
	})
}

describe('V2 plugin definition', () => {
	test('default export exposes a stable id and a setup function', () => {
		const entry = plugin as unknown as { id?: unknown; setup?: unknown }
		expect(typeof entry.id).toBe('string')
		expect(entry.id).toBe('agent-fallback')
		expect(typeof entry.setup).toBe('function')
	})
})

describe('V2 fallback resend', () => {
	test('a rate-limit retry aborts the host retry and resends with the next model', async () => {
		const target = await start({
			enabled: true,
			default: baseChain,
			cooldownSeconds: { rateLimit: 60 }
		})
		await captureRequest(target)
		target.emit({
			type: 'session.retry.scheduled',
			data: {
				sessionID: 's1',
				assistantMessageID: 'msg_a1',
				attempt: 1,
				at: 1,
				error: { type: 'RateLimitError', message: 'rate limit exceeded', status: 429 }
			}
		})
		await target.waitFor(() => target.calls.prompt.length > 0)
		expect(target.calls.interrupt).toEqual([{ sessionID: 's1', resume: false }])
		expect(target.calls.switchModel).toEqual([{ sessionID: 's1', model: { providerID: 'prov', id: 'm2' } }])
		expect(target.calls.prompt[0]).toMatchObject({ sessionID: 's1', text: 'please fix the bug', files: [] })
		expect(typeof target.calls.prompt[0]?.id).toBe('string')
	})

	test('a terminal execution failure falls back from a quota error', async () => {
		// Quota cools the whole provider pool, so the next entry must be another provider.
		const target = await start({ enabled: true, default: ['prov/m1', 'zen/m2'] })
		await captureRequest(target)
		target.emit({
			type: 'session.execution.failed',
			data: {
				sessionID: 's1',
				error: { type: 'QuotaError', message: 'insufficient balance', status: 402 }
			}
		})
		await target.waitFor(() => target.calls.prompt.length > 0)
		expect(target.calls.switchModel).toEqual([{ sessionID: 's1', model: { providerID: 'zen', id: 'm2' } }])
	})

	test('carries the chain entry variant when one is configured', async () => {
		const target = await start({
			enabled: true,
			default: ['prov/m1', { model: 'prov/m2', variant: 'deep' }]
		})
		await captureRequest(target)
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'overloaded', status: 503 } }
		})
		await target.waitFor(() => target.calls.prompt.length > 0)
		expect(target.calls.switchModel[0]).toEqual({
			sessionID: 's1',
			model: { providerID: 'prov', id: 'm2', variant: 'deep' }
		})
	})
})

describe('V2 never falls back', () => {
	test('on errors the classifier does not classify as fallback-eligible', async () => {
		const target = await start({ enabled: true, default: baseChain })
		await captureRequest(target)
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'invalid request', status: 400 } }
		})
		await sleep(40)
		expect(target.calls.prompt).toEqual([])
		expect(target.calls.switchModel).toEqual([])
	})

	test('when the plugin is disabled', async () => {
		const target = await start({ enabled: false, default: baseChain })
		await captureRequest(target)
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'rate limit exceeded', status: 429 } }
		})
		await sleep(40)
		expect(target.calls.prompt).toEqual([])
	})

	test('for an explicitly empty agent chain even when a default exists', async () => {
		const target = await start({
			enabled: true,
			agents: { coder: [] },
			default: baseChain
		})
		await captureRequest(target, 's1', 'coder')
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'rate limit exceeded', status: 429 } }
		})
		await sleep(40)
		expect(target.calls.prompt).toEqual([])
	})
})

describe('V2 cooldowns and validation', () => {
	test('a quota failure cools the whole pool for later sessions', async () => {
		const target = await start({
			enabled: true,
			default: ['go/a', 'go/b', 'zen/c'],
			pools: { go: 'gopool' }
		})

		await captureRequest(target, 's1', 'coder')
		await target.fire('context', { sessionID: 's1', agent: 'coder', model: { providerID: 'go', id: 'a' } })
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'usage limit reached', status: 402 } }
		})
		await target.waitFor(() => target.calls.prompt.length === 1)
		expect(target.calls.switchModel[0]?.model).toEqual({ providerID: 'zen', id: 'c' })

		await captureRequest(target, 's2', 'coder')
		await target.fire('context', { sessionID: 's2', agent: 'coder', model: { providerID: 'go', id: 'a' } })
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's2', error: { message: 'rate limit exceeded', status: 429 } }
		})
		await target.waitFor(() => target.calls.prompt.length === 2)
		// go/b stays cooling for the second session too.
		expect(target.calls.switchModel[1]?.model).toEqual({ providerID: 'zen', id: 'c' })
	})

	test('warns about configured agents missing from the live agent list', async () => {
		const target = await start({
			enabled: true,
			agents: { ghost: ['prov/m1'] },
			default: baseChain
		})
		await target.waitFor(() => target.logs.some((entry) => entry.line.includes('unknown agent "ghost"')))
		expect(target.logs.some((entry) => entry.line.includes('unknown agent "ghost"'))).toBe(true)
	})

	test('reports config issues through the console logger', async () => {
		const target = await start({ default: ['prov/m1'], bogus: true })
		await target.waitFor(() => target.logs.some((entry) => entry.line.includes('unknown configuration key')))
		expect(target.logs.some((entry) => entry.line.includes('unknown configuration key'))).toBe(true)
	})
})

describe('V2 lifecycle', () => {
	test('cleanup disposes every registration and stops the event loop', async () => {
		const target = await start({ enabled: true, default: baseChain })
		expect(target.registrations.length).toBeGreaterThan(0)
		await target.cleanup()
		expect(target.hooks.size).toBe(0)
		target.emit({
			type: 'session.execution.failed',
			data: { sessionID: 's1', error: { message: 'rate limit exceeded', status: 429 } }
		})
		await sleep(30)
		expect(target.calls.prompt).toEqual([])
	})
})

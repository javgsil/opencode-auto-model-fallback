/**
 * OpenCode V2 adapter for the agent fallback chain.
 *
 * V2 replaces V1's single `(input, output)` hook objects with domain hooks and
 * a public event stream, so this module re-wires the same domain logic
 * (config, classifier, selection, cooldown) onto:
 *
 * - `session.hook("prompt")`  — captures the original request (V1 `chat.message`)
 * - `session.hook("context")` — records the agent/model actually used (V1 `chat.params`)
 * - `event.subscribe()`       — terminal failures and retries (V1 `event` hook)
 * - `session.switchModel` + `session.prompt` + `session.interrupt` — the resend
 *
 * The settings file format and resolution order are unchanged: `loadConfig`
 * still owns discovery. Agent validation reads the live registry
 * (`agent.list()`) instead of the V1 `config` hook agent map.
 *
 * The phantom `Task cancelled` guard has no V2 equivalent: the V2 `context`
 * hook exposes model-facing messages (`@opencode/ai` `Message`), which carry no
 * child session id and no mutable tool `state`. See the task report.
 */

import { chainFor, parseModelRef, resolvePool, type ChainEntry, type PluginConfig } from '../domain/config'
import { createPoolCooldowns } from '../domain/cooldown'
import { classifyError } from '../domain/error-classifier'
import { chainEntryForIdentity, sameChainEntry, selectNextEntry, type FailingIdentity } from '../domain/selection'
import { unknownAgentNames } from './agents'
import { defaultConfigLoaderDeps, loadConfig, type ConfigLoaderDeps } from './config-loader'
import { createConsoleLogger, type Logger } from './log'

type V2Registration = { dispose: () => Promise<void> | void }
type V2Hook = (name: string, callback: (event: unknown) => Promise<void> | void) => Promise<V2Registration>

type ModelRef = { providerID: string; id: string; variant?: string }

/** Structural subset of the V2 plugin context the fallback engine needs. */
export type V2Context = {
	location: { directory: string }
	agent: { list: () => Promise<{ data: ReadonlyArray<{ id?: string; name?: string }> }> }
	session: {
		hook: V2Hook
		switchModel: (input: { sessionID: string; model: ModelRef }) => Promise<void>
		prompt: (input: {
			sessionID: string
			id?: string
			text: string
			files?: readonly unknown[]
			agents?: readonly unknown[]
			skills?: readonly unknown[]
		}) => Promise<unknown>
		interrupt: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>
	}
	event: { subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<unknown> }
}

export type FallbackDeps = {
	/** Injectable config-loader dependencies; defaults to the real filesystem. */
	configLoader?: Omit<ConfigLoaderDeps, 'projectDirectory'>
	/** Override the pool-cooldown clock (tests). */
	now?: () => number
}

type Identity = { agent?: string; providerID?: string; modelID?: string; variant?: string }

type CapturedPrompt = {
	text: string
	files?: readonly unknown[]
	agents?: readonly unknown[]
	skills?: readonly unknown[]
}

type SessionState = {
	identity: Identity
	/** The current request's resendable prompt. */
	prompt?: CapturedPrompt
	/** Arbitrary-term failures observed for this request. */
	failed: ChainEntry[]
	/** Everything consumed this request. */
	attempted: ChainEntry[]
	/** Event keys already handled (envelope ids, unique across redeliveries). */
	handled: Set<string>
	exhaustedLogged: boolean
	/** True while this plugin's own resend is being admitted. */
	pendingResend: boolean
	/** Message id of the live genuine request; repeated ids are our own echo. */
	currentMessageID?: string
	/** Text of the in-flight resend, used only when the host omits a message id. */
	resendText: string
	/** Message ids this plugin assigned to its own resends. */
	resendIDs: Set<string>
	/** Every admitted user message id seen for this session. */
	seenMessageIDs: Set<string>
	requestSeq: number
	resendSeq: number
	/** Per-session serialization: unrelated sessions never wait on each other. */
	queue: Promise<void>
	/** A retry takeover that reported `interrupted: false` leaves the old
	 * execution running. Its terminal event is the retry's twin, so the next
	 * terminal failure is attributed to this identity instead of the new model.
	 */
	pendingRetryTwin?: FailingIdentity
	/** Assistant message of the live step; a retry naming another one is stale. */
	liveAssistantMessageID?: string
}

type Takeover = { ok: boolean; interrupted: boolean }

const EVENT_RETRY_MIN_MS = 50
const EVENT_RETRY_MAX_MS = 1000
/** Microtask turns a session operation gets before the event loop moves on. */
const SETTLE_TURNS = 20

function readString(value: unknown, key: string): string | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	const found: unknown = (value as Record<string, unknown>)[key]
	return typeof found === 'string' ? found : undefined
}

function readNumber(value: unknown, key: string): number | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	const found: unknown = (value as Record<string, unknown>)[key]
	return typeof found === 'number' ? found : undefined
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorDetails(error: unknown): { message?: string; statusCode?: number } {
	if (typeof error !== 'object' || error === null) return {}
	const record = error as Record<string, unknown>
	return {
		message: typeof record.message === 'string' ? record.message : undefined,
		statusCode: typeof record.status === 'number' ? record.status : undefined
	}
}

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/**
 * Unique id for one resend, shaped like opencode's own (`msg_` + 12
 * time-ordered hex chars + 14 random chars). The V2 prompt input accepts a
 * caller-provided `id`, which is how the prompt hook recognizes our own resend
 * instead of guessing from the prompt text.
 */
function nextResendMessageID(): string {
	const time = ((BigInt(Date.now()) * 0x1000n) | 1n) & 0xffffffffffffn
	const random = crypto.getRandomValues(new Uint8Array(14))
	let suffix = ''
	for (const byte of random) suffix += ID_ALPHABET.charAt(byte % ID_ALPHABET.length)
	return `msg_${time.toString(16).padStart(12, '0')}${suffix}`
}

/**
 * Wait for `work` only while it settles within a small microtask budget. A
 * fast session operation is complete when the event returns, so callers see
 * its effects; a blocked one is detached, so the event loop keeps serving other
 * sessions. The per-session queue still orders the detached work.
 */
async function settle(work: Promise<void>): Promise<void> {
	let done = false
	void work.then(
		() => {
			done = true
		},
		() => {
			done = true
		}
	)
	for (let turn = 0; turn < SETTLE_TURNS && !done; turn += 1) await Promise.resolve()
}

/**
 * Build the V2 `setup` body. The default export calls it with the live context;
 * tests can inject config-loader and clock dependencies.
 */
export function createFallbackSetup(ctx: V2Context, deps: FallbackDeps = {}) {
	return async function setup(): Promise<() => Promise<void>> {
		const logger: Logger = createConsoleLogger()

		const loaderDeps: ConfigLoaderDeps =
			deps.configLoader === undefined
				? defaultConfigLoaderDeps(ctx.location.directory)
				: { projectDirectory: ctx.location.directory, ...deps.configLoader }
		const loaded = loadConfig(loaderDeps)
		const config: PluginConfig = loaded.config
		for (const issue of loaded.issues) {
			const text = `${issue.path}: ${issue.message}`
			if (issue.severity === 'error') logger.error(text)
			else logger.warn(text)
		}

		/** Validation reads the live agent registry; failures degrade to a debug log. */
		const validateAgents = async (): Promise<void> => {
			try {
				const result = await ctx.agent.list()
				const known = new Set<string>()
				for (const entry of Array.isArray(result?.data) ? result.data : []) {
					const name =
						typeof entry?.name === 'string' && entry.name.length > 0
							? entry.name
							: typeof entry?.id === 'string' && entry.id.length > 0
								? entry.id
								: undefined
					if (name !== undefined) known.add(name)
				}
				if (known.size === 0) return
				for (const name of unknownAgentNames(config.agents, known)) {
					logger.warn(`unknown agent "${name}" in the agent-fallback configuration`)
				}
			} catch (error) {
				logger.debug(`agent validation skipped: ${describeError(error)}`)
			}
		}
		void validateAgents()

		const sessions = new Map<string, SessionState>()
		let disposed = false
		const abort = new AbortController()
		const cooldowns = createPoolCooldowns(config.cooldownSeconds, deps.now ?? Date.now)

		const getState = (sessionID: string): SessionState => {
			let state = sessions.get(sessionID)
			if (state === undefined) {
				state = {
					identity: {},
					failed: [],
					attempted: [],
					handled: new Set<string>(),
					exhaustedLogged: false,
					pendingResend: false,
					resendText: '',
					resendIDs: new Set<string>(),
					seenMessageIDs: new Set<string>(),
					requestSeq: 0,
					resendSeq: 0,
					queue: Promise.resolve()
				}
				sessions.set(sessionID, state)
			}
			return state
		}

		const enqueue = (sessionID: string, work: () => Promise<void>): Promise<void> => {
			const state = getState(sessionID)
			const run = state.queue
				.then(
					() => (disposed ? undefined : work()),
					() => (disposed ? undefined : work())
				)
				.catch((error) => {
					logger.error(`fallback worker failed: ${describeError(error)}`)
				})
			state.queue = run
			return run
		}

		const entryAvailable = (entry: ChainEntry): boolean => {
			const ref = parseModelRef(entry.model)
			if (ref === null) return true
			return !cooldowns.isCooling({ pool: resolvePool(ref.providerID, config.pools), model: entry.model })
		}

		const logExhausted = (
			sessionID: string,
			agent: string,
			state: SessionState,
			chain: readonly ChainEntry[],
			failing: FailingIdentity
		): void => {
			if (state.exhaustedLogged) return
			state.exhaustedLogged = true
			if (selectNextEntry(chain, failing, state.attempted) !== null) {
				logger.warn(
					`fallback chain for agent "${agent}" in session ${sessionID}: every remaining entry is cooling down`
				)
			} else {
				logger.warn(`fallback chain exhausted for agent "${agent}" in session ${sessionID}`)
			}
		}

		/** Stop the host's own retry loop; never throws. */
		const takeOver = async (sessionID: string): Promise<Takeover> => {
			try {
				const result = await ctx.session.interrupt({ sessionID, resume: false })
				const interrupted = !(
					typeof result === 'object' &&
					result !== null &&
					(result as Record<string, unknown>).interrupted === false
				)
				return { ok: true, interrupted }
			} catch (error) {
				logger.error(`interrupt failed for session ${sessionID}: ${describeError(error)}`)
				return { ok: false, interrupted: false }
			}
		}

		/**
		 * Take over a retry and arm the twin marker when the host could not stop
		 * the old execution. Returns whether the request is still the live one.
		 */
		const takeOverRetry = async (
			sessionID: string,
			state: SessionState,
			failing: FailingIdentity
		): Promise<boolean> => {
			const requestSeq = state.requestSeq
			const takeover = await takeOver(sessionID)
			if (disposed || abort.signal.aborted) return false
			if (!takeover.ok) return false
			if (state.requestSeq !== requestSeq) return false
			if (!takeover.interrupted) state.pendingRetryTwin = failing
			return true
		}

		/** Send the captured request with `next`'s model. */
		const resendNext = async (
			sessionID: string,
			state: SessionState,
			next: ChainEntry
		): Promise<'sent' | 'rejected' | 'invalid'> => {
			const target = parseModelRef(next.model)
			if (target === null) return 'invalid'
			const prompt = state.prompt
			if (prompt === undefined) return 'invalid'

			state.attempted.push(next)
			state.pendingResend = true
			state.resendText = prompt.text
			const resendID = nextResendMessageID()
			state.resendIDs.add(resendID)
			state.seenMessageIDs.add(resendID)
			state.resendSeq += 1
			const resendSeq = state.resendSeq
			const requestSeq = state.requestSeq
			try {
				await ctx.session.switchModel({
					sessionID,
					model: {
						providerID: target.providerID,
						id: target.modelID,
						...(next.variant === undefined ? {} : { variant: next.variant })
					}
				})
				// Check BEFORE the send: a newer prompt, a newer resend, or unload
				// invalidates this resend and must not reach `prompt`.
				if (disposed || abort.signal.aborted) return 'invalid'
				if (state.requestSeq !== requestSeq || state.resendSeq !== resendSeq) return 'invalid'
				await ctx.session.prompt({
					sessionID,
					id: resendID,
					text: prompt.text,
					...(prompt.files === undefined ? {} : { files: prompt.files }),
					...(prompt.agents === undefined ? {} : { agents: prompt.agents }),
					...(prompt.skills === undefined ? {} : { skills: prompt.skills })
				})
				if (disposed || abort.signal.aborted) return 'invalid'
				if (state.requestSeq !== requestSeq || state.resendSeq !== resendSeq) return 'invalid'
				state.identity = {
					agent: state.identity.agent,
					providerID: target.providerID,
					modelID: target.modelID,
					variant: next.variant
				}
				const suffix = next.variant === undefined ? '' : ` (${next.variant})`
				logger.info(`falling back for session ${sessionID}: ${next.model}${suffix}`)
				return 'sent'
			} catch (error) {
				if (state.requestSeq !== requestSeq || state.resendSeq !== resendSeq) return 'invalid'
				state.pendingResend = false
				logger.error(`resend failed for session ${sessionID}: ${describeError(error)}`)
				return 'rejected'
			}
		}

		const dropFailure = (state: SessionState, entry: ChainEntry): void => {
			const drop = (entries: ChainEntry[]): void => {
				const at = entries.lastIndexOf(entry)
				if (at !== -1) entries.splice(at, 1)
			}
			drop(state.failed)
			drop(state.attempted)
		}

		const handleFailure = async (
			sessionID: string,
			error: unknown,
			meta: {
				retry: boolean
				eventID?: string
				fallbackKey: string
				generation?: number
				assistantMessageID?: string
			}
		): Promise<void> => {
			if (!config.enabled || disposed) return
			const state = getState(sessionID)
			// The event may have been queued behind a slower request; a newer prompt
			// owns the session now, so its work must not touch the new execution.
			if (meta.generation !== undefined && state.requestSeq !== meta.generation) return
			if (state.pendingResend) return
			// A retry naming an assistant message other than the live step belongs to
			// a previous step/request when a live step is known.
			if (
				meta.retry &&
				meta.assistantMessageID !== undefined &&
				state.liveAssistantMessageID !== undefined &&
				meta.assistantMessageID !== state.liveAssistantMessageID
			) {
				return
			}

			const details = errorDetails(error)
			const kind = classifyError(details).kind
			if (kind === 'not-fallback') return

			// Envelope ids are unique per delivery; keying on them lets a genuine
			// second execution fail while a redelivered event stays deduped.
			const key = meta.eventID !== undefined ? `event:${meta.eventID}` : `${meta.fallbackKey}:${state.requestSeq}`
			if (state.handled.has(key)) return
			state.handled.add(key)

			// A late terminal event of an incompletely interrupted retry belongs to
			// the previous generation, not to the model the session runs now.
			let identity = state.identity
			if (!meta.retry && state.pendingRetryTwin !== undefined) {
				identity = { agent: state.identity.agent, ...state.pendingRetryTwin }
				state.pendingRetryTwin = undefined
			}

			const { agent, providerID, modelID, variant } = identity
			if (agent === undefined || providerID === undefined || modelID === undefined) return

			const failing: FailingIdentity = { providerID, modelID, ...(variant === undefined ? {} : { variant }) }
			const failingEntry = chainEntryForIdentity(failing)
			if (state.failed.some((entry) => sameChainEntry(entry, failingEntry))) return
			if (state.prompt === undefined) {
				logger.warn(`no prompt captured for session ${sessionID}; skipping fallback`)
				return
			}

			state.failed.push(failingEntry)
			state.attempted.push(failingEntry)
			cooldowns.mark(kind, { pool: resolvePool(providerID, config.pools), model: failingEntry.model })

			const chain = chainFor(agent, config)
			if (chain.length === 0) return

			let next = selectNextEntry(chain, failing, state.attempted, entryAvailable)
			if (next === null) {
				// No replacement exists, so the host's own retry is the only chance:
				// log the exhaustion and leave that retry loop alone.
				logExhausted(sessionID, agent, state, chain, failing)
				return
			}

			// Interrupt the host retry only when a replacement is actually ready.
			if (meta.retry) {
				if (!(await takeOverRetry(sessionID, state, failing))) {
					dropFailure(state, failingEntry)
					return
				}
			}

			// A rejected switch/send must not abandon the request: mark that entry
			// failed and continue to the next eligible one (bounded by the chain).
			while (next !== null) {
				const requestSeq = state.requestSeq
				const outcome = await resendNext(sessionID, state, next)
				if (outcome !== 'rejected') return
				if (disposed || abort.signal.aborted || state.requestSeq !== requestSeq) return
				state.failed.push(next)
				next = selectNextEntry(chain, failing, state.attempted, entryAvailable)
			}
			logExhausted(sessionID, agent, state, chain, failing)
		}

		const onPrompt = (event: unknown): void => {
			const sessionID = readString(event, 'sessionID')
			if (sessionID === undefined || sessionID.length === 0) return
			const state = getState(sessionID)
			const prompt = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).prompt : undefined
			const text = readString(prompt, 'text') ?? ''
			const messageID = readString(event, 'messageID')
			// This plugin's own resend is admitted through the same hook. It carries
			// the caller-provided id (real V2) or reuses the request's id (some hosts),
			// so identity — never text — decides. A distinct id is a genuine new
			// request even when its text equals the request being resent.
			if (
				state.pendingResend &&
				messageID !== undefined &&
				(state.resendIDs.has(messageID) || state.seenMessageIDs.has(messageID))
			) {
				return
			}
			if (state.pendingResend && messageID === undefined && text === state.resendText) return
			if (messageID !== undefined) {
				state.seenMessageIDs.add(messageID)
				state.currentMessageID = messageID
			}
			state.prompt = {
				text,
				...(typeof prompt === 'object' && prompt !== null
					? {
							files: (prompt as Record<string, unknown>).files as readonly unknown[] | undefined,
							agents: (prompt as Record<string, unknown>).agents as readonly unknown[] | undefined,
							skills: (prompt as Record<string, unknown>).skills as readonly unknown[] | undefined
						}
					: {})
			}
			state.identity = {}
			state.failed = []
			state.attempted = []
			state.handled.clear()
			state.exhaustedLogged = false
			state.pendingResend = false
			state.pendingRetryTwin = undefined
			state.liveAssistantMessageID = undefined
			state.resendText = ''
			state.requestSeq += 1
		}

		const onContext = (event: unknown): void => {
			const sessionID = readString(event, 'sessionID')
			if (sessionID === undefined || sessionID.length === 0) return
			const state = getState(sessionID)
			const agent = readString(event, 'agent')
			if (agent !== undefined) state.identity.agent = agent
			const model = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).model : undefined
			const providerID = readString(model, 'providerID')
			const modelID = readString(model, 'id')
			if (providerID !== undefined) state.identity.providerID = providerID
			if (modelID !== undefined) state.identity.modelID = modelID
			state.identity.variant = readString(model, 'variant')
			state.pendingResend = false
		}

		const handleEvent = async (event: unknown): Promise<void> => {
			const type = readString(event, 'type')
			if (type === undefined) return
			const data = typeof event === 'object' && event !== null ? (event as Record<string, unknown>).data : undefined
			const sessionID = readString(data, 'sessionID')
			const eventID = readString(event, 'id')

			if (type === 'session.model.selected') {
				if (sessionID === undefined) return
				const state = getState(sessionID)
				const model = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).model : undefined
				const providerID = readString(model, 'providerID')
				const modelID = readString(model, 'id')
				if (providerID !== undefined) state.identity.providerID = providerID
				if (modelID !== undefined) state.identity.modelID = modelID
				state.identity.variant = readString(model, 'variant')
				return
			}
			if (type === 'session.agent.selected') {
				if (sessionID === undefined) return
				const agent = readString(data, 'agent')
				if (agent !== undefined) getState(sessionID).identity.agent = agent
				return
			}
			if (type === 'session.deleted') {
				if (sessionID !== undefined) sessions.delete(sessionID)
				return
			}
			// Execution lifecycle is the positive evidence that a retry twin can no
			// longer be pending: the old execution ended (succeeded/interrupted) or a
			// new one started. Until one of these, an immediate terminal failure is
			// attributed to the retry's previous generation.
			if (
				type === 'session.execution.succeeded' ||
				type === 'session.execution.interrupted' ||
				type === 'session.execution.started' ||
				type === 'session.step.started'
			) {
				if (sessionID === undefined) return
				const state = getState(sessionID)
				state.pendingRetryTwin = undefined
				if (type === 'session.step.started') {
					const agent = readString(data, 'agent')
					const model = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).model : undefined
					if (agent !== undefined) state.identity.agent = agent
					const providerID = readString(model, 'providerID')
					const modelID = readString(model, 'id')
					if (providerID !== undefined) state.identity.providerID = providerID
					if (modelID !== undefined) state.identity.modelID = modelID
					state.identity.variant = readString(model, 'variant')
					const assistantMessageID = readString(data, 'assistantMessageID')
					if (assistantMessageID !== undefined) state.liveAssistantMessageID = assistantMessageID
				} else {
					state.liveAssistantMessageID = undefined
				}
				return
			}
			if (type === 'session.retry.scheduled') {
				if (sessionID === undefined) return
				const error = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).error : undefined
				const messageID = readString(data, 'assistantMessageID') ?? ''
				const attempt = readNumber(data, 'attempt') ?? 0
				// Capture the live generation at receipt: if a newer prompt wins while
				// this event waits in the queue, the work is stale and must be dropped.
				const generation = getState(sessionID).requestSeq
				await settle(
					enqueue(sessionID, () =>
						handleFailure(sessionID, error, {
							retry: true,
							eventID,
							fallbackKey: `retry:${messageID}:${attempt}`,
							generation,
							assistantMessageID: readString(data, 'assistantMessageID')
						})
					)
				)
				return
			}
			if (type === 'session.execution.failed') {
				if (sessionID === undefined) return
				const error = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).error : undefined
				const messageID = readString(data, 'assistantMessageID') ?? ''
				const errorType = readString(error, 'type') ?? ''
				const generation = getState(sessionID).requestSeq
				await settle(
					enqueue(sessionID, () =>
						handleFailure(sessionID, error, {
							retry: false,
							eventID,
							fallbackKey: `failed:${messageID}:${errorType}`,
							generation
						})
					)
				)
			}
		}

		const consumeEvents = async (): Promise<void> => {
			let retryMs = EVENT_RETRY_MIN_MS
			while (!disposed) {
				try {
					for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
						if (disposed) return
						retryMs = EVENT_RETRY_MIN_MS
						try {
							await handleEvent(event)
						} catch (error) {
							logger.error(`event handler failed: ${describeError(error)}`)
						}
					}
				} catch (error) {
					if (disposed || abort.signal.aborted) return
					logger.debug(`event stream ended: ${describeError(error)}`)
				}
				if (disposed) return
				await sleep(retryMs)
				retryMs = Math.min(retryMs * 2, EVENT_RETRY_MAX_MS)
			}
		}

		const registrations: V2Registration[] = []
		registrations.push(await ctx.session.hook('prompt', onPrompt))
		registrations.push(await ctx.session.hook('context', onContext))
		const listening = consumeEvents()

		return async () => {
			disposed = true
			abort.abort()
			await Promise.all(registrations.map((registration) => registration.dispose()))
			await listening
			await Promise.all([...sessions.values()].map((state) => state.queue))
		}
	}
}

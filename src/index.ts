import { createFallbackSetup, type V2Context } from './runtime/v2'

/**
 * OpenCode V2 plugin entry point. OpenCode reads the default export's `id` and
 * `setup`, so this is the V2 definition shape without depending on the runtime
 * package. `setup` registers the prompt/context hooks and the event
 * subscription and returns the cleanup that disposes both.
 */
export default {
	id: 'agent-fallback',
	setup: (ctx: V2Context) => createFallbackSetup(ctx)()
}

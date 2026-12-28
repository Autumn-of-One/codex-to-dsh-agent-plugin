export const inject = ['subagents','agents','sessions','agentDefaultModel','headlessStartup','sessionQuery','sessionPersistence']
export function apply(ctx) {
  const exit = ctx.get('appExit')
  setTimeout(async () => {
    try {
      const { run } = await import(process.env.TRIAL_MODULE)
      await run(ctx)
      exit(0)
    } catch (error) {
      console.error('TRIAL_FAILURE', error.message)
      exit(1)
    }
  }, 800)
}

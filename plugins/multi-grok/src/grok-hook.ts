import { pathToFileURL } from 'node:url';

/**
 * grok's PreToolUse and PostToolUse command hook (Multi's home for grok, `home.ts`): hands
 * grok's hook input to the gateway that started this grok (`MULTI_GROK_HOOK`, a loopback
 * URL with a secret path) and prints its answer. A grok Multi did not start has no such
 * URL, and the hook says nothing, so grok goes on as it would without it.
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = process.argv[2];
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
  }
  const url = process.env.MULTI_GROK_HOOK;
  if (url && (event === 'pre' || event === 'post')) {
    try {
      const response = await fetch(`${url}/${event}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: input,
      });
      const answer = (await response.text()).trim();
      if (response.ok && answer) {
        console.log(answer);
      }
    } catch {
      // No answer leaves grok's call as it was.
    }
  }
}

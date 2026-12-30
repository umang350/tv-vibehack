// Stands in for a coding CLI: reads the prompt on stdin and does what the scenario file says.
import { pathToFileURL } from 'node:url';

let prompt = '';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
const type = prompt.startsWith('You are leading') ? 'plan'
  : /^You are \S+, reviewing/.test(prompt) ? 'review'
    : prompt.includes('is being merged into') ? 'conflict'
      : prompt.includes('Fix these problems') ? 'fix' : 'work';
const step = prompt.match(/Your part is "part-([\w-]+):/)?.[1];
const scenario = (await import(pathToFileURL(process.argv[2]))).default;
const out = await scenario[type]({ step, prompt });
console.log(typeof out === 'string' ? out : JSON.stringify(out));

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function createLogger(dir, echo = true) {
  mkdirSync(dir, { recursive: true });
  return (record) => {
    const entry = { ts: new Date().toISOString(), ...record };
    appendFileSync(join(dir, `run_${entry.ts.slice(0, 10)}.jsonl`), `${JSON.stringify(entry)}\n`);
    if (echo) console.log(JSON.stringify(entry));
  };
}

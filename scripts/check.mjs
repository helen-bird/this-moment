import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

for (const dir of ['src', 'public', 'scripts', 'test']) {
  for (const name of readdirSync(dir).filter(name => /\.m?js$/.test(name)))
    execFileSync(process.execPath, ['--check', dir + '/' + name], { stdio: 'inherit' });
}

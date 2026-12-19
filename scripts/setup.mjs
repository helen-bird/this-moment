// Local development only. Never overwrite an owner's existing configuration.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const file = new URL('../.dev.vars', import.meta.url);
try {
  await writeFile(file, 'THIS_MOMENT_ACCESS_CODE=' + randomBytes(24).toString('hex') + '\n',
    { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  console.log('Local sign-in code saved in .dev.vars. Open it privately to sign in. Never commit it.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Kept the existing .dev.vars. Use its THIS_MOMENT_ACCESS_CODE to sign in.');
}

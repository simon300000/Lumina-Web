// SPDX-License-Identifier: AGPL-3.0-only
// References of the gradient card workflow (extract, save, merge, import) from the original app.
//
//   node tools/oracle/gen_gradient_fit.mjs            writes tests/fixtures/numerics/gradient_fit/
//   node tools/oracle/gen_gradient_fit.mjs --check    writes to build/oracle/data/ and compares
//   Names after that run only these cases. manifest.json lists all cases, so --check then skips it.
//
// Each case gets its own original server (run.sh server, only 127.0.0.1) with a new, empty data
// directory, because saved materials affect each other. gen_gradient_fit.py sends the requests.
// The server is stopped after its case, and the run fails if its own process is still there. Only
// this one PID is checked, because finding child processes or open ports could read the list of all
// processes. Nothing is deleted.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const runner = join(root, 'tools/oracle/run.sh');
const fixtures = join(root, 'tests/fixtures/numerics/gradient_fit');
const PORT = 18791;
const ALL = ['normal_auto', 'history', 'k60', 'uniform', 'mean', 'none_selected', 'close_scores', 'import_merge', 'errors'];

const args = process.argv.slice(2);
const check = args[0] === '--check';
const names = args.slice(check ? 1 : 0);
const cases = names.length ? names : ALL;
for (const name of cases) if (!ALL.includes(name)) throw new Error(`unknown case ${name}`);

const run = `gradient_fit-${Date.now()}`;
const dataRoot = join(root, 'build/oracle/data');
const out = check ? join(dataRoot, run, 'out') : fixtures;
const logs = join(root, 'build/gradient_fit', run);
mkdirSync(logs, { recursive: true });

function start(name, data, ...command) {
  const child = spawn('bash', [runner, ...command], { cwd: root, env: { ...process.env, ORACLE_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(join(logs, `${name}.log`));
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = new Promise((done) => child.once('exit', (code, signal) => done(code ?? signal)));
  return { child, exited };
}

/** Looks only at this process. */
function alive(pid) {
  try {
    process.kill(pid, 0); // checks only, sends no signal
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

const healthy = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
};

for (const name of cases) {
  if (await healthy()) throw new Error(`port ${PORT} is already in use by another server`);
  const data = `${run}-${name}`;
  const server = start(`${name}.server`, data, 'server', String(PORT));
  let stopped = null;
  void server.exited.then((code) => (stopped = code));
  try {
    const deadline = Date.now() + 120_000;
    while (!(await healthy())) {
      if (stopped !== null) throw new Error(`the server of ${name} stopped (${stopped})`);
      if (Date.now() > deadline) throw new Error(`the server of ${name} did not start`);
      await new Promise((done) => setTimeout(done, 250));
    }
    const client = start(name, run, 'python', 'tools/oracle/gen_gradient_fit.py', name, String(PORT), join(dataRoot, data, 'materials'), out);
    const code = await client.exited;
    console.log(`${name}: exit ${code}`);
    if (code !== 0) throw new Error(`${name} failed, see ${logs}`);
  } finally {
    if (stopped === null) server.child.kill('SIGTERM');
    console.log(`${name}: server stopped (${await server.exited})`);
    if (alive(server.child.pid)) {
      console.log(`${name}: server ${server.child.pid} is still running`);
      process.exitCode = 1;
    }
  }
}

if (check) {
  const list = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : [])
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort();
  const made = list(out).filter((f) => cases === ALL || f !== 'manifest.json');
  if (cases === ALL && made.join() !== list(fixtures).join()) throw new Error('different files');
  const changed = made.filter((f) => !readFileSync(join(out, f)).equals(readFileSync(join(fixtures, f))));
  console.log(`${made.length} files compared, ${changed.length} differ ${changed.join(' ')}`);
  if (changed.length) process.exitCode = 1;
}

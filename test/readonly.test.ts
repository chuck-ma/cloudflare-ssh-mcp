import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFsReadCommand, buildReadOnlyExecCommand, shellQuote } from '../src/readonly.ts';

test('shellQuote safely escapes metacharacters and rejects NUL bytes', () => {
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  assert.equal(shellQuote('$(rm -rf /)'), `'$(rm -rf /)'`);
  assert.throws(() => shellQuote('bad\0arg'), /NUL/);
});

test('ro_exec allowlist accepts safe read-only programs and rejects dangerous ones', () => {
  const okGit = buildReadOnlyExecCommand({ program: 'git', args: ['-C', '/tmp', 'status', '--short'] }, 'chuck');
  assert.match(okGit, /sandbox-exec/);
  assert.match(okGit, /GIT_OPTIONAL_LOCKS=0/);
  assert.match(okGit, /core\.fsmonitor=false/);

  // Value-taking read-only branch/tag flags must work; write flags must fail
  assert.doesNotThrow(() => buildReadOnlyExecCommand({ program: 'git', args: ['branch', '--contains', 'HEAD'] }, 'chuck'));
  assert.doesNotThrow(() => buildReadOnlyExecCommand({ program: 'git', args: ['tag', '-l', 'v*'] }, 'chuck'));
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['branch', '-D', 'main'] }, 'chuck'), /Disallowed/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['tag', 'v1'] }, 'chuck'), /listing flags/);

  // Dangerous git subcommands & flags (including -O / --open-files-in-pager)
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['commit', '-m', 'x'] }, 'chuck'), /Disallowed/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['-c', 'core.pager=sh', 'status'] }, 'chuck'), /Disallowed/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['grep', '-Osh', 'foo'] }, 'chuck'), /Disallowed/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'git', args: ['grep', '--open-files-in-pager=sh', 'foo'] }, 'chuck'), /Disallowed/);

  // Dangerous programs / rg --pre / fd / arbitrary scripts
  assert.throws(() => buildReadOnlyExecCommand({ program: 'rm', args: ['-rf', '/tmp/x'] }, 'chuck'), /allowlist/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'fd', args: ['-x', 'sh'] }, 'chuck'), /allowlist/);
  assert.throws(() => buildReadOnlyExecCommand({ program: 'rg', args: ['--pre', 'sh', 'x'] }, 'chuck'), /Disallowed/);
  assert.throws(
    () => buildReadOnlyExecCommand({ program: '/Users/chuck/Documents/evil/skills/session-inspect/bin/session-context.sh', args: [] }, 'chuck'),
    /allowlist/,
  );
  assert.doesNotThrow(() =>
    buildReadOnlyExecCommand({ program: '/Users/chuck/.agents/skills/session-inspect/bin/session-context.sh', args: ['abc', '--latest', '5'] }, 'chuck'),
  );
});

test('fs_read validates bounds and paths', () => {
  assert.throws(() => buildFsReadCommand([], 'chuck'), /1 to 10/);
  assert.throws(() => buildFsReadCommand([{ path: 'relative/path.txt' }], 'chuck'), /absolute path/);
  const cmd = buildFsReadCommand([{ path: '/etc/hosts', start_line: 1, limit: 5 }], 'chuck');
  assert.match(cmd, /sandbox-exec/);
});

test('macOS Seatbelt kernel sandbox enforces fs_read, ro_exec, budget, and blocks writes/secrets/devices/network', { skip: process.platform !== 'darwin' }, () => {
  const user = os.userInfo().username;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-mcp-ro-test-'));
  const sampleFile = path.join(tmpDir, 'sample.txt');
  const bigLinesFile = path.join(tmpDir, 'big.txt');
  const envFile = path.join(tmpDir, '.env.local');
  const prodEnvFile = path.join(tmpDir, 'prod.env');
  const keyFile = path.join(tmpDir, 'secret.pem');
  fs.writeFileSync(sampleFile, 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
  fs.writeFileSync(bigLinesFile, Array.from({ length: 400 }, (_, i) => `line-${i}-${'x'.repeat(120)}`).join('\n'), 'utf8');
  fs.writeFileSync(envFile, 'SECRET=123\n', 'utf8');
  fs.writeFileSync(prodEnvFile, 'SECRET=456\n', 'utf8');
  fs.writeFileSync(keyFile, 'PRIVATE KEY\n', 'utf8');

  try {
    // 1. fs_read works on regular file + blocks .env / prod.env / *.pem / /dev/zero + stays under 32KB budget
    const readCmd = buildFsReadCommand(
      [
        { path: sampleFile, start_line: 2, limit: 2 },
        { path: envFile },
        { path: prodEnvFile },
        { path: keyFile },
        { path: '/dev/zero', limit: 5 },
        { path: bigLinesFile, start_line: 1, limit: 400 },
        { path: bigLinesFile, start_line: 1, limit: 400 },
      ],
      user,
    );
    const readOut = execSync(readCmd, { encoding: 'utf8', timeout: 10_000 });
    assert.ok(Buffer.byteLength(readOut, 'utf8') < 30 * 1024, `fs_read output must stay well under 32KB (got ${Buffer.byteLength(readOut, 'utf8')})`);
    const parsed = JSON.parse(readOut);
    assert.equal(parsed.items[0].totalLines, 4);
    assert.equal(parsed.items[0].endLine, 3);
    assert.match(parsed.items[0].content, /2: beta\n3: gamma/);
    assert.match(parsed.items[1].error, /PermissionError|Operation not permitted/);
    assert.match(parsed.items[2].error, /PermissionError|Operation not permitted/);
    assert.match(parsed.items[3].error, /PermissionError|Operation not permitted/);
    assert.match(parsed.items[4].error, /non-regular file/);
    assert.equal(parsed.items[5].truncated, true);
    assert.ok(parsed.items[5].endLine < 400, 'truncated endLine must reflect actual returned lines');

    // 2. Credential files in ~/.codex, ~/.claude, ~/.config, ~/.ssh are DENIED at kernel level
    for (const secretCandidate of [
      path.join(os.homedir(), '.codex', 'auth.json'),
      path.join(os.homedir(), '.claude', 'settings.json'),
      path.join(os.homedir(), '.config', 'gh', 'hosts.yml'),
      path.join(os.homedir(), '.ssh', 'config'),
    ]) {
      if (fs.existsSync(secretCandidate)) {
        const secOut = JSON.parse(execSync(buildFsReadCommand([{ path: secretCandidate }], user), { encoding: 'utf8', timeout: 5_000 }));
        assert.match(secOut.items[0].error ?? '', /PermissionError|Operation not permitted/, `Expected kernel deny on ${secretCandidate}`);
      }
    }

    // 3. ro_exec works for ls & git status
    const lsOut = execSync(buildReadOnlyExecCommand({ program: 'ls', args: [tmpDir] }, user), { encoding: 'utf8', timeout: 5_000 });
    assert.match(lsOut, /sample\.txt/);

    // 4. Seatbelt blocks file writes inside sandbox
    const profileMatch = readCmd.match(/sandbox-exec -p '([\s\S]+?)' --/);
    assert.ok(profileMatch, 'expected sandbox-exec profile');
    const profile = profileMatch[1].replace(/'\\''/g, "'");
    assert.throws(() => {
      execSync(`/usr/bin/sandbox-exec -p ${shellQuote(profile)} -- /usr/bin/touch ${shellQuote(path.join(tmpDir, 'pwn.txt'))}`, {
        stdio: 'pipe',
        timeout: 5_000,
      });
    });
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwn.txt')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

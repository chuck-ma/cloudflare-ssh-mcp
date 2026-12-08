export interface FsReadItem {
  path: string;
  start_line?: number;
  limit?: number;
}

export interface RoExecInput {
  program: string;
  args: string[];
  cwd?: string;
}

const SIMPLE_READONLY_PROGRAMS = new Set([
  'rg',
  'jq',
  'wc',
  'stat',
  'ls',
  'head',
  'tail',
  'cat',
  'file',
  'nl',
  'diff',
  'pwd',
  'whoami',
  'uname',
  'date',
  'which',
]);

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'rev-parse',
  'ls-files',
  'describe',
  'shortlog',
  'grep',
  'branch',
  'tag',
]);

const ALLOWED_GIT_BRANCH_TAG_BOOL_FLAGS = new Set([
  '--show-current',
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--list',
  '-l',
]);

const ALLOWED_GIT_BRANCH_TAG_VALUE_FLAGS = new Set([
  '--contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
]);

const ALLOWED_SCRIPT_RE =
  /^\/(?:Users|home)\/[A-Za-z0-9._-]+\/\.agents\/skills\/session-inspect\/bin\/session-(?:context|inspect|tools|tree)\.sh$/;

export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Arguments must not contain NUL bytes');
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function assertAbsolutePath(p: string, label: string): void {
  if (!p || !p.startsWith('/') || p.includes('\0')) {
    throw new Error(`${label} must be a non-empty absolute path`);
  }
}

export function buildSeatbeltProfile(sshUser: string): string {
  const safeUser = /^[A-Za-z0-9._-]+$/.test(sshUser) ? sshUser : '';
  const userDenies = safeUser
    ? [
        `  (subpath "/Users/${safeUser}/.ssh")`,
        `  (subpath "/Users/${safeUser}/.aws")`,
        `  (subpath "/Users/${safeUser}/.gnupg")`,
        `  (subpath "/Users/${safeUser}/.docker")`,
        `  (subpath "/Users/${safeUser}/.kube")`,
        `  (subpath "/Users/${safeUser}/.config")`,
        `  (subpath "/Users/${safeUser}/.codex")`,
        `  (subpath "/Users/${safeUser}/.claude")`,
        `  (subpath "/Users/${safeUser}/.gemini")`,
        `  (subpath "/Users/${safeUser}/Library/Keychains")`,
        `  (subpath "/Users/${safeUser}/Library/Preferences")`,
        `  (subpath "/Users/${safeUser}/Library/Application Support")`,
        `  (subpath "/Users/${safeUser}/Library/Cookies")`,
        `  (subpath "/Users/${safeUser}/Library/Safari")`,
        `  (subpath "/Users/${safeUser}/Library/Messages")`,
        `  (literal "/Users/${safeUser}/.npmrc")`,
        `  (literal "/Users/${safeUser}/.netrc")`,
        `  (literal "/Users/${safeUser}/.pypirc")`,
        `  (literal "/Users/${safeUser}/.git-credentials")`,
      ]
    : [];
  const userReAllows = safeUser
    ? [
        '(allow file-read-metadata',
        `  (literal "/Users/${safeUser}/.codex")`,
        `  (literal "/Users/${safeUser}/.claude")`,
        `  (literal "/Users/${safeUser}/.gemini")`,
        `  (literal "/Users/${safeUser}/.gemini/antigravity")`,
        `  (literal "/Users/${safeUser}/.gemini/config"))`,
        '(allow file-read*',
        `  (subpath "/Users/${safeUser}/.codex/sessions")`,
        `  (subpath "/Users/${safeUser}/.claude/projects")`,
        `  (subpath "/Users/${safeUser}/.gemini/antigravity/brain")`,
        `  (subpath "/Users/${safeUser}/.gemini/config/skills")`,
        `  (literal "/Users/${safeUser}/.gemini/config/AGENTS.md"))`,
      ]
    : [];
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null") (literal "/private/dev/null"))',
    '(deny network*)',
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))',
    '(deny file-read*',
    ...userDenies,
    '  (regex #"^/Users/[^/]+/(\\.ssh|\\.aws|\\.gnupg|\\.docker|\\.kube|\\.config|\\.codex|\\.claude|\\.gemini)(/|$)")',
    '  (regex #"^/Users/[^/]+/Library/(Keychains|Preferences|Application Support|Cookies|Safari|Messages)(/|$)")',
    '  (regex #"^/Users/[^/]+/\\.(npmrc|netrc|pypirc|git-credentials)$")',
    '  (regex #"/\\.env(\\.[^/]*)?$")',
    '  (regex #"/[^/]+\\.env(\\.[^/]*)?$")',
    '  (regex #"/env$")',
    '  (regex #"\\.(pem|key|p12|pfx|kdbx)$")',
    '  (regex #"/id_(rsa|ed25519|ecdsa|dsa)$")',
    '  (regex #"/wrangler\\.local\\.jsonc?$"))',
    ...userReAllows,
  ].join('\n');
}

function validateGitArgs(args: string[]): void {
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === '-C') {
      if (i + 1 >= args.length) throw new Error('git -C requires a path argument');
      assertAbsolutePath(args[i + 1], 'git -C path');
      i += 2;
      continue;
    }
    if (token === '--no-pager' || token === '--literal-pathspecs') {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Disallowed git global option: ${token}`);
    }
    break;
  }
  if (i >= args.length) {
    throw new Error('git requires a read-only subcommand');
  }
  const sub = args[i];
  if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`Disallowed git subcommand: ${sub}`);
  }
  const rest = args.slice(i + 1);
  for (const arg of rest) {
    if (
      arg === '--output' ||
      arg.startsWith('--output=') ||
      arg === '--ext-diff' ||
      arg === '--textconv' ||
      arg === '--exec-path' ||
      arg.startsWith('--exec-path=') ||
      arg === '-O' ||
      arg.startsWith('-O') ||
      arg === '--open-files-in-pager' ||
      arg.startsWith('--open-files-in-pager=') ||
      arg === '--upload-pack' ||
      arg.startsWith('--upload-pack=') ||
      arg === '--receive-pack' ||
      arg.startsWith('--receive-pack=')
    ) {
      throw new Error(`Disallowed git flag: ${arg}`);
    }
  }
  if (sub === 'branch' || sub === 'tag') {
    let sawList = false;
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j];
      if (arg.startsWith('-')) {
        const eq = arg.indexOf('=');
        const flagName = eq >= 0 ? arg.slice(0, eq) : arg;
        if (ALLOWED_GIT_BRANCH_TAG_BOOL_FLAGS.has(flagName)) {
          if (flagName === '-l' || flagName === '--list') sawList = true;
          continue;
        }
        if (ALLOWED_GIT_BRANCH_TAG_VALUE_FLAGS.has(flagName)) {
          if (eq < 0) {
            if (j + 1 >= rest.length) throw new Error(`git ${sub} ${flagName} requires a value`);
            j += 1;
          }
          continue;
        }
        throw new Error(`Disallowed git ${sub} flag: ${arg}`);
      }
      if (!sawList) {
        throw new Error(`git ${sub} only supports read-only listing flags (pass --list before patterns)`);
      }
    }
  }
}

function validateRgArgs(args: string[]): void {
  for (const arg of args) {
    if (arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob=')) {
      throw new Error(`Disallowed rg flag: ${arg}`);
    }
  }
}

export function buildReadOnlyExecCommand(input: RoExecInput, sshUser: string): string {
  const program = input.program.trim();
  const args = input.args ?? [];
  if (!program || program.includes('\0')) {
    throw new Error('program must be non-empty');
  }
  if (input.cwd !== undefined) {
    assertAbsolutePath(input.cwd, 'cwd');
  }

  let execArgv: string[];
  if (program === 'git') {
    validateGitArgs(args);
    execArgv = [
      'git',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.pager=cat',
      '-c', 'diff.external=',
      '-c', 'core.sshCommand=/usr/bin/false',
      '-c', 'core.hooksPath=/dev/null',
      ...args,
    ];
  } else if (program === 'rg') {
    validateRgArgs(args);
    execArgv = ['rg', ...args];
  } else if (SIMPLE_READONLY_PROGRAMS.has(program)) {
    execArgv = [program, ...args];
  } else if (ALLOWED_SCRIPT_RE.test(program)) {
    execArgv = ['/bin/bash', program, ...args];
  } else {
    throw new Error(`Program not in read-only allowlist: ${program}`);
  }

  const profile = buildSeatbeltProfile(sshUser);
  const quotedArgv = execArgv.map(shellQuote).join(' ');
  const envPrefix =
    'env -u SSH_AUTH_SOCK -u DOCKER_HOST ' +
    'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin ' +
    'GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1';
  const sandboxCmd = `${envPrefix} /usr/bin/sandbox-exec -p ${shellQuote(profile)} -- ${quotedArgv}`;
  if (input.cwd) {
    return `cd ${shellQuote(input.cwd)} && ${sandboxCmd}`;
  }
  return sandboxCmd;
}

const FS_READ_PYTHON = [
  'import hashlib, json, os, stat, sys',
  'MAX_FILE_BYTES = 20 * 1024 * 1024',
  'TOTAL_CONTENT_BUDGET = 22000',
  'items = json.loads(sys.argv[1])',
  'out = []',
  'remaining = TOTAL_CONTENT_BUDGET',
  'for it in items:',
  '    path = it["path"]',
  '    start = max(1, int(it.get("start_line", 1)))',
  '    limit = max(1, min(800, int(it.get("limit", 200))))',
  '    try:',
  '        st = os.stat(path)',
  '        if not stat.S_ISREG(st.st_mode):',
  '            out.append({"path": path, "error": "Refused non-regular file"})',
  '            continue',
  '        if st.st_size > MAX_FILE_BYTES:',
  '            out.append({"path": path, "error": f"File too large ({st.st_size} bytes > {MAX_FILE_BYTES})"})',
  '            continue',
  '        h = hashlib.sha256()',
  '        with open(path, "rb") as fb:',
  '            while True:',
  '                chunk = fb.read(1024 * 1024)',
  '                if not chunk:',
  '                    break',
  '                h.update(chunk)',
  '        sha = h.hexdigest()',
  '        total = 0',
  '        out_lines = []',
  '        used = 0',
  '        truncated = False',
  '        last_line = start - 1',
  '        end_target = start + limit - 1',
  '        with open(path, "r", encoding="utf-8", errors="replace") as ft:',
  '            for idx, raw_line in enumerate(ft, 1):',
  '                total = idx',
  '                if idx < start or idx > end_target:',
  '                    continue',
  '                if truncated:',
  '                    continue',
  '                line = raw_line.rstrip("\\r\\n")',
  '                entry = f"{idx}: {line}"',
  '                entry_bytes = len(entry.encode("utf-8")) + (1 if out_lines else 0)',
  '                if used + entry_bytes > remaining:',
  '                    truncated = True',
  '                    continue',
  '                out_lines.append(entry)',
  '                used += entry_bytes',
  '                last_line = idx',
  '        remaining = max(0, remaining - used)',
  '        content = "\\n".join(out_lines)',
  '        if truncated:',
  '            content = (content + "\\n" if content else "") + "...[truncated: output budget reached]"',
  '        rec = {"path": path, "totalLines": total, "startLine": start, "endLine": last_line, "sha256": sha, "content": content}',
  '        if truncated:',
  '            rec["truncated"] = True',
  '        out.append(rec)',
  '    except Exception as exc:',
  '        out.append({"path": path, "error": f"{type(exc).__name__}: {exc}"})',
  'print(json.dumps({"items": out}, ensure_ascii=False))',
].join('\n');

export function buildFsReadCommand(items: FsReadItem[], sshUser: string): string {
  if (!Array.isArray(items) || items.length === 0 || items.length > 10) {
    throw new Error('items must contain 1 to 10 entries');
  }
  const normalized = items.map(item => {
    assertAbsolutePath(item.path, 'item.path');
    return {
      path: item.path,
      start_line: item.start_line ?? 1,
      limit: item.limit ?? 200,
    };
  });
  const profile = buildSeatbeltProfile(sshUser);
  const envPrefix =
    'env -u SSH_AUTH_SOCK -u DOCKER_HOST ' +
    'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  return (
    `${envPrefix} /usr/bin/sandbox-exec -p ${shellQuote(profile)} -- ` +
    `/usr/bin/python3 -c ${shellQuote(FS_READ_PYTHON)} ${shellQuote(JSON.stringify(normalized))}`
  );
}

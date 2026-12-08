import { McpServer } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import { authorize, unauthorized, type AccessConfig } from './auth';
import { buildFsReadCommand, buildReadOnlyExecCommand } from './readonly';
import { execute, type SshConfig } from './ssh';

interface Env extends AccessConfig, SshConfig {}

function formatSshError(env: Env, error: unknown, prefix: string): string {
  const detail = error instanceof Error ? error.message : `${prefix} failed`;
  return [env.SSH_PRIVATE_KEY]
    .filter(Boolean)
    .reduce((message, secret) => message.split(secret).join('[redacted]'), detail);
}

function registerReadOnlyTools(server: McpServer, env: Env) {
  const roAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerTool('fs_read', {
    title: 'Batch read file slices on remote Mac (kernel read-only)',
    description:
      'Read line ranges from 1 to 10 regular files on the remote Mac in one call inside a kernel-enforced read-only Seatbelt sandbox (no writes, no network, credential/config/secret directories denied; requires /usr/bin/python3 on remote Mac). Returns numbered lines, totalLines, actual endLine, and file sha256 within a 22KB batch budget.',
    inputSchema: z.object({
      items: z
        .array(
          z.object({
            path: z.string().min(1).max(1024).describe('Absolute file path on the remote Mac'),
            start_line: z.number().int().min(1).default(1).describe('1-based starting line number'),
            limit: z.number().int().min(1).max(800).default(200).describe('Max lines to return (1-800)'),
          }),
        )
        .min(1)
        .max(10),
      timeout_seconds: z.number().int().min(1).max(25).default(15),
    }),
    annotations: roAnnotations,
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: [] }] },
  }, async ({ items, timeout_seconds }) => {
    try {
      const command = buildFsReadCommand(items, env.SSH_USER);
      const result = await execute(env, command, timeout_seconds);
      if (result.exitStatus === 0 && !result.truncated && result.stdout.trim()) {
        return { content: [{ type: 'text' as const, text: result.stdout.trim() }], isError: false };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        isError: result.exitStatus !== 0 || Boolean(result.truncated),
      };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Read-only fs_read failed: ${formatSshError(env, error, 'fs_read')}` }],
        isError: true,
      };
    }
  });

  server.registerTool('ro_exec', {
    title: 'Run allowlisted read-only inspection command on remote Mac (kernel read-only)',
    description:
      'Execute an allowlisted read-only command (rg, read-only git status/diff/log/show/blame/rev-parse/ls-files/branch/tag, jq, wc, stat, ls, head, tail, cat, file, nl, diff, or session-inspect scripts) inside a macOS kernel read-only Seatbelt sandbox (zero writes, zero network, credential/config/secret directories denied). Pass program and args array directly without shell string syntax. Check exitStatus in JSON output (e.g. rg exitStatus=1 means no match).',
    inputSchema: z.object({
      program: z.string().min(1).max(256).describe('Allowlisted program name (e.g. rg, git, ls) or allowlisted session-inspect script path'),
      args: z.array(z.string().max(4096)).max(64).default([]).describe('Argument array passed directly without shell expansion'),
      cwd: z.string().min(1).max(1024).optional().describe('Optional absolute working directory'),
      timeout_seconds: z.number().int().min(1).max(25).default(15),
    }),
    annotations: roAnnotations,
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: [] }] },
  }, async ({ program, args, cwd, timeout_seconds }) => {
    try {
      const command = buildReadOnlyExecCommand({ program, args, cwd }, env.SSH_USER);
      const result = await execute(env, command, timeout_seconds);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        isError: false,
      };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Read-only ro_exec failed: ${formatSshError(env, error, 'ro_exec')}` }],
        isError: true,
      };
    }
  });
}

function createServer(env: Env, mode: 'full' | 'ro') {
  const server = new McpServer({
    name: mode === 'ro' ? 'cloudflare-ssh-ro' : 'cloudflare-ssh',
    version: '0.2.0',
  });

  registerReadOnlyTools(server, env);

  if (mode === 'full') {
    server.registerTool('ssh_exec', {
      title: 'Execute a command on a remote host over SSH',
      description: 'Execute one command on the owner\'s configured remote host as the configured SSH user. The target and credentials are server-side. The command uses the remote user\'s configured default shell; match its syntax or explicitly invoke the required interpreter. Each call starts a new session: working directory and environment do not persist. Commands must finish within 25 seconds. Do not automatically retry a timed-out or disconnected command: execution may already have happened. Returns stdout, stderr and exitStatus; nonempty stderr alone does not imply failure.',
      inputSchema: z.object({
        command: z.string().min(1).max(8192).describe('A command in the remote SSH user’s default shell'),
        timeout_seconds: z.number().int().min(1).max(25).default(15),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [] }] },
    }, async ({ command, timeout_seconds }) => {
      try {
        const result = await execute(env, command, timeout_seconds);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          isError: result.exitStatus !== 0,
        };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `SSH operation failed: ${formatSshError(env, error, 'SSH request')}. If execution started, its outcome may be unknown; inspect before retrying.` }],
          isError: true,
        };
      }
    });
  }

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path !== '/mcp' && path !== '/mcp/ro') return new Response('Not found', { status: 404 });
    if (!await authorize(request, env)) return unauthorized(env);
    const mode = path === '/mcp/ro' ? 'ro' : 'full';
    const response = await createMcpHandler(() => createServer(env, mode), {
      route: path,
      allowedHostnames: [new URL(env.PUBLIC_ORIGIN).hostname],
      allowedOriginHostnames: ['chatgpt.com', 'gemini.google.com'],
      responseMode: 'json',
    })(request, env, ctx);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
} satisfies ExportedHandler<Env>;

import type { SshConfig } from './ssh.ts';

export interface McpRoute {
  machineId: string | null;
  mode: 'full' | 'ro';
}

export type MachineTargetResult =
  | { ok: true; machineId: string | null; mode: 'full' | 'ro'; ssh: SshConfig }
  | { ok: false; status: 404 | 503; message: string };

const MACHINE_ROUTE = /^\/([a-z][a-z0-9-]{0,31})\/mcp(\/ro)?$/;

export function parseMcpRoute(pathname: string): McpRoute | null {
  if (pathname === '/mcp') return { machineId: null, mode: 'full' };
  if (pathname === '/mcp/ro') return { machineId: null, mode: 'ro' };
  const match = MACHINE_ROUTE.exec(pathname);
  if (!match) return null;
  return { machineId: match[1], mode: match[2] ? 'ro' : 'full' };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVpcBinding(value: unknown): value is SshConfig['SSH_VPC'] {
  return typeof value === 'object' && value !== null && typeof (value as { connect?: unknown }).connect === 'function';
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function parseMachinesMap(raw: unknown): { ok: true; map: Record<string, unknown> | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, map: null };
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: true, map: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainRecord(parsed) ? { ok: true, map: parsed } : { ok: false };
    } catch {
      return { ok: false };
    }
  }
  if (isPlainRecord(raw)) return { ok: true, map: raw };
  return { ok: false };
}

export function resolveMachineTarget(
  route: McpRoute,
  env: SshConfig & { MACHINES?: string | Record<string, unknown> } & Record<string, unknown>,
): MachineTargetResult {
  if (route.machineId === null) {
    return {
      ok: true,
      machineId: null,
      mode: route.mode,
      ssh: {
        SSH_VPC: env.SSH_VPC,
        SSH_USER: env.SSH_USER,
        SSH_PORT: env.SSH_PORT,
        SSH_HOST_KEY: env.SSH_HOST_KEY,
        SSH_PRIVATE_KEY: env.SSH_PRIVATE_KEY,
      },
    };
  }

  const parsedMap = parseMachinesMap(env.MACHINES);
  if (!parsedMap.ok) {
    return { ok: false, status: 503, message: 'Invalid MACHINES configuration' };
  }
  if (parsedMap.map === null) {
    return { ok: false, status: 404, message: 'Not found' };
  }

  // Enforce unique VPC binding names and host keys across all configured machines and the primary target.
  const seenVpcs = new Set<string>(['SSH_VPC']);
  const seenHostKeys = new Set<string>();
  const primaryHostKey = nonEmptyString(env.SSH_HOST_KEY);
  if (primaryHostKey) seenHostKeys.add(primaryHostKey);

  for (const [id, item] of Object.entries(parsedMap.map)) {
    if (!isPlainRecord(item)) {
      return { ok: false, status: 503, message: `Invalid configuration for machine ${id}` };
    }
    const vpcName = nonEmptyString(item.vpc);
    const keySecretName = nonEmptyString(item.keySecret);
    const hostKey = nonEmptyString(item.hostKey);
    if (keySecretName === 'SSH_PRIVATE_KEY') {
      return { ok: false, status: 503, message: `Machine ${id} must not reuse primary SSH_PRIVATE_KEY` };
    }
    if (vpcName) {
      if (seenVpcs.has(vpcName)) {
        return { ok: false, status: 503, message: `Machine ${id} duplicates VPC binding ${vpcName}` };
      }
      seenVpcs.add(vpcName);
    }
    if (hostKey) {
      if (seenHostKeys.has(hostKey)) {
        return { ok: false, status: 503, message: `Machine ${id} duplicates hostKey` };
      }
      seenHostKeys.add(hostKey);
    }
  }

  const rawEntry = parsedMap.map[route.machineId];
  if (rawEntry === undefined) {
    return { ok: false, status: 404, message: 'Not found' };
  }
  if (!isPlainRecord(rawEntry)) {
    return { ok: false, status: 503, message: `Invalid configuration for machine ${route.machineId}` };
  }

  if (route.mode === 'full' && rawEntry.full !== true) {
    return { ok: false, status: 404, message: 'Not found' };
  }

  const vpcName = nonEmptyString(rawEntry.vpc);
  const keySecretName = nonEmptyString(rawEntry.keySecret);
  const sshUser = nonEmptyString(rawEntry.user);
  const hostKey = nonEmptyString(rawEntry.hostKey);
  const port = rawEntry.port === undefined ? undefined : nonEmptyString(String(rawEntry.port));

  if (!vpcName || !keySecretName || !sshUser || !hostKey) {
    return { ok: false, status: 503, message: `Incomplete configuration for machine ${route.machineId}` };
  }

  const vpcBinding = env[vpcName];
  const privateKey = env[keySecretName];
  if (!isVpcBinding(vpcBinding) || typeof privateKey !== 'string' || !privateKey.trim()) {
    return { ok: false, status: 503, message: `Missing VPC binding or SSH key secret for machine ${route.machineId}` };
  }

  return {
    ok: true,
    machineId: route.machineId,
    mode: route.mode,
    ssh: {
      SSH_VPC: vpcBinding,
      SSH_USER: sshUser,
      SSH_PORT: port ?? undefined,
      SSH_HOST_KEY: hostKey,
      SSH_PRIVATE_KEY: privateKey,
    },
  };
}

export function formatSshError(sshPrivateKey: string | undefined, error: unknown, prefix: string): string {
  const detail = error instanceof Error ? error.message : `${prefix} failed`;
  return sshPrivateKey ? detail.split(sshPrivateKey).join('[redacted]') : detail;
}

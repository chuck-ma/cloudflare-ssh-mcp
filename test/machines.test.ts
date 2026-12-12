import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSshError, parseMcpRoute, resolveMachineTarget } from '../src/machines.ts';

function fakeVpc(label: string) {
  return {
    label,
    connect() {
      throw new Error(`connect(${label}) not expected in unit test`);
    },
  };
}

function baseEnv(extra: Record<string, unknown> = {}) {
  return {
    SSH_VPC: fakeVpc('mbp'),
    SSH_USER: 'chuck',
    SSH_PORT: '22222',
    SSH_HOST_KEY: 'SHA256:mbp-host-key',
    SSH_PRIVATE_KEY: 'PRIVATE-KEY-MBP',
    ...extra,
  };
}

test('parseMcpRoute handles default routes, machine routes, and rejects invalid paths', () => {
  assert.deepEqual(parseMcpRoute('/mcp'), { machineId: null, mode: 'full' });
  assert.deepEqual(parseMcpRoute('/mcp/ro'), { machineId: null, mode: 'ro' });
  assert.deepEqual(parseMcpRoute('/air/mcp/ro'), { machineId: 'air', mode: 'ro' });
  assert.deepEqual(parseMcpRoute('/air/mcp'), { machineId: 'air', mode: 'full' });
  assert.deepEqual(parseMcpRoute('/mac-mini-2/mcp/ro'), { machineId: 'mac-mini-2', mode: 'ro' });

  for (const invalid of ['/', '/mcp/', '/mcp/ro/', '/Air/mcp/ro', '/air/mcp/rw', '/a/b/mcp/ro', '/-bad/mcp/ro', `/${'a'.repeat(33)}/mcp/ro`]) {
    assert.equal(parseMcpRoute(invalid), null, `expected ${invalid} to be rejected`);
  }
});

test('resolveMachineTarget preserves default MBP routes untouched', () => {
  const env = baseEnv();
  const full = resolveMachineTarget({ machineId: null, mode: 'full' }, env);
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(full.machineId, null);
    assert.equal(full.mode, 'full');
    assert.equal(full.ssh.SSH_VPC, env.SSH_VPC);
    assert.equal(full.ssh.SSH_HOST_KEY, 'SHA256:mbp-host-key');
    assert.equal(full.ssh.SSH_PRIVATE_KEY, 'PRIVATE-KEY-MBP');
  }

  const ro = resolveMachineTarget({ machineId: null, mode: 'ro' }, env);
  assert.equal(ro.ok, true);
  if (ro.ok) {
    assert.equal(ro.mode, 'ro');
    assert.equal(ro.ssh.SSH_USER, 'chuck');
  }
});

test('resolveMachineTarget accepts both native Wrangler JSON object and JSON string MACHINES', () => {
  const airVpc = fakeVpc('air');
  const labVpc = fakeVpc('lab');
  const machinesObj = {
    air: {
      vpc: 'SSH_VPC_AIR',
      keySecret: 'SSH_PRIVATE_KEY_AIR',
      user: 'chuck',
      port: '22222',
      hostKey: 'SHA256:air-host-key',
    },
    lab: {
      vpc: 'SSH_VPC_LAB',
      keySecret: 'SSH_PRIVATE_KEY_LAB',
      user: 'chuck',
      hostKey: 'SHA256:lab-host-key',
      full: true,
    },
  };

  for (const machinesVal of [machinesObj, JSON.stringify(machinesObj)]) {
    const env = baseEnv({
      SSH_VPC_AIR: airVpc,
      SSH_PRIVATE_KEY_AIR: 'PRIVATE-KEY-AIR',
      SSH_VPC_LAB: labVpc,
      SSH_PRIVATE_KEY_LAB: 'PRIVATE-KEY-LAB',
      MACHINES: machinesVal,
    });

    const airRo = resolveMachineTarget({ machineId: 'air', mode: 'ro' }, env);
    assert.equal(airRo.ok, true);
    if (airRo.ok) {
      assert.equal(airRo.machineId, 'air');
      assert.equal(airRo.mode, 'ro');
      assert.equal(airRo.ssh.SSH_VPC, airVpc);
      assert.equal(airRo.ssh.SSH_PORT, '22222');
      assert.equal(airRo.ssh.SSH_HOST_KEY, 'SHA256:air-host-key');
      assert.equal(airRo.ssh.SSH_PRIVATE_KEY, 'PRIVATE-KEY-AIR');
    }

    assert.deepEqual(resolveMachineTarget({ machineId: 'air', mode: 'full' }, env), {
      ok: false,
      status: 404,
      message: 'Not found',
    });

    const labFull = resolveMachineTarget({ machineId: 'lab', mode: 'full' }, env);
    assert.equal(labFull.ok, true);
    if (labFull.ok) {
      assert.equal(labFull.ssh.SSH_PORT, undefined);
    }

    assert.deepEqual(resolveMachineTarget({ machineId: 'ghost', mode: 'ro' }, env), {
      ok: false,
      status: 404,
      message: 'Not found',
    });
  }
});

test('resolveMachineTarget rejects primary/duplicate VPC, secret, or hostKey reuse with 503', () => {
  const cases = [
    {
      label: 'reuses primary SSH_VPC',
      extra: {
        SSH_PRIVATE_KEY_AIR: 'PRIVATE-KEY-AIR',
        MACHINES: { air: { vpc: 'SSH_VPC', keySecret: 'SSH_PRIVATE_KEY_AIR', user: 'chuck', hostKey: 'SHA256:air' } },
      },
    },
    {
      label: 'reuses primary SSH_PRIVATE_KEY',
      extra: {
        SSH_VPC_AIR: fakeVpc('air'),
        MACHINES: { air: { vpc: 'SSH_VPC_AIR', keySecret: 'SSH_PRIVATE_KEY', user: 'chuck', hostKey: 'SHA256:air' } },
      },
    },
    {
      label: 'reuses primary SSH_HOST_KEY',
      extra: {
        SSH_VPC_AIR: fakeVpc('air'),
        SSH_PRIVATE_KEY_AIR: 'PRIVATE-KEY-AIR',
        MACHINES: { air: { vpc: 'SSH_VPC_AIR', keySecret: 'SSH_PRIVATE_KEY_AIR', user: 'chuck', hostKey: 'SHA256:mbp-host-key' } },
      },
    },
    {
      label: 'two machines share hostKey',
      extra: {
        SSH_VPC_AIR: fakeVpc('air'),
        SSH_VPC_LAB: fakeVpc('lab'),
        SSH_PRIVATE_KEY_AIR: 'PRIVATE-KEY-AIR',
        SSH_PRIVATE_KEY_LAB: 'PRIVATE-KEY-LAB',
        MACHINES: {
          air: { vpc: 'SSH_VPC_AIR', keySecret: 'SSH_PRIVATE_KEY_AIR', user: 'chuck', hostKey: 'SHA256:dup' },
          lab: { vpc: 'SSH_VPC_LAB', keySecret: 'SSH_PRIVATE_KEY_LAB', user: 'chuck', hostKey: 'SHA256:dup' },
        },
      },
    },
  ];

  for (const { label, extra } of cases) {
    const res = resolveMachineTarget({ machineId: 'air', mode: 'ro' }, baseEnv(extra));
    assert.equal(res.ok, false, label);
    if (!res.ok) assert.equal(res.status, 503, label);
  }
});

test('resolveMachineTarget fails closed with 503 on malformed MACHINES or missing bindings/secrets', () => {
  assert.deepEqual(resolveMachineTarget({ machineId: 'air', mode: 'ro' }, baseEnv()), {
    ok: false,
    status: 404,
    message: 'Not found',
  });

  for (const malformed of ['{not-json', ['not-an-object'], 42]) {
    const res = resolveMachineTarget({ machineId: 'air', mode: 'ro' }, baseEnv({ MACHINES: malformed }));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 503);
  }

  const missingSecret = resolveMachineTarget(
    { machineId: 'air', mode: 'ro' },
    baseEnv({
      SSH_VPC_AIR: fakeVpc('air'),
      MACHINES: {
        air: { vpc: 'SSH_VPC_AIR', keySecret: 'SSH_PRIVATE_KEY_AIR', user: 'chuck', hostKey: 'SHA256:air' },
      },
    }),
  );
  assert.equal(missingSecret.ok, false);
  if (!missingSecret.ok) assert.equal(missingSecret.status, 503);

  const missingVpc = resolveMachineTarget(
    { machineId: 'air', mode: 'ro' },
    baseEnv({
      SSH_PRIVATE_KEY_AIR: 'PRIVATE-KEY-AIR',
      MACHINES: {
        air: { vpc: 'SSH_VPC_AIR', keySecret: 'SSH_PRIVATE_KEY_AIR', user: 'chuck', hostKey: 'SHA256:air' },
      },
    }),
  );
  assert.equal(missingVpc.ok, false);
  if (!missingVpc.ok) assert.equal(missingVpc.status, 503);
});

test('formatSshError redacts the active machine private key', () => {
  const err = new Error('auth failed with PRIVATE-KEY-AIR on socket');
  assert.equal(formatSshError('PRIVATE-KEY-AIR', err, 'ro_exec'), 'auth failed with [redacted] on socket');
  assert.equal(formatSshError('PRIVATE-KEY-AIR', 'non-error', 'ro_exec'), 'ro_exec failed');
});

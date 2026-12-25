import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { normalizeConfig } from '../src/config.mjs';
import { generateStrongPassword, isPortAvailable } from '../src/init.mjs';
import {
  assertSafePath,
  checkUserRemovalSafety,
  detectInstallation,
  findActiveRuns,
  findNginxArtifacts,
  parseSystemdUnit,
} from '../src/lifecycle.mjs';

describe('lifecycle and init helpers', () => {
  it('normalizeConfig accepts empty projects array and rejects non-array', () => {
    const ok = normalizeConfig({ auth: false, projects: [] });
    assert.deepEqual(ok.projects, []);
    assert.throws(() => normalizeConfig({ auth: false, projects: 'bad' }), /must be an array/u);
  });

  it('assertSafePath rejects dangerous directories and accepts specific install paths', () => {
    for (const bad of ['', '/', '/etc', '/opt', '/var', '/var/lib', '/usr', '/root', '/home', '/tmp', '/etc/']) {
      assert.throws(() => assertSafePath(bad, 'TEST_DIR'), /unsafe/u);
    }
    assert.equal(assertSafePath('/opt/deployed', 'TEST_DIR'), '/opt/deployed');
    assert.equal(assertSafePath('/etc/deployed', 'TEST_DIR'), '/etc/deployed');
  });

  it('parseSystemdUnit extracts User, Group, WorkingDirectory, and --config path', () => {
    const unit = `
[Service]
User=app-deploy
Group=app-group
WorkingDirectory=/srv/deployed
ExecStart=/usr/bin/node /srv/deployed/bin/deployed.mjs serve --config /etc/custom-deployed/deployed.json
`;
    assert.deepEqual(parseSystemdUnit(unit), {
      serviceUser: 'app-deploy',
      serviceGroup: 'app-group',
      installDir: '/srv/deployed',
      configFile: '/etc/custom-deployed/deployed.json',
    });
  });

  it('detectInstallation prefers env vars over detected unit values', () => {
    const files = new Map([
      [
        '/etc/systemd/system/deployed.service',
        'User=deploy\nGroup=deploy\nWorkingDirectory=/srv/dep\nExecStart=/usr/bin/node /srv/dep/bin/deployed.mjs serve --config /etc/dep/deployed.json\n',
      ],
      [
        '/etc/dep/deployed.json',
        JSON.stringify({ dataDir: '/data/dep', allowedHosts: ['dep.example.com'], basePath: '/panel' }),
      ],
    ]);
    const fsImpl = {
      existsSync: (p) => files.has(p),
      readFileSync: (p) => files.get(p),
    };

    const detected = detectInstallation({ env: {}, fsImpl });
    assert.equal(detected.installed, true);
    assert.equal(detected.installDir, '/srv/dep');
    assert.equal(detected.configFile, '/etc/dep/deployed.json');
    assert.equal(detected.dataDir, '/data/dep');
    assert.equal(detected.serviceUser, 'deploy');
    assert.equal(detected.panelUrl, 'https://dep.example.com/panel/');

    const overridden = detectInstallation({ env: { DEPLOYED_USER: 'other', DEPLOYED_DIR: '/custom/dir' }, fsImpl });
    assert.equal(overridden.serviceUser, 'other');
    assert.equal(overridden.installDir, '/custom/dir');
  });

  it('findActiveRuns returns only running runs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'deployed-runs-'));
    try {
      const runsDir = join(tmp, 'projects', 'app', 'runs');
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(join(runsDir, 'r1.json'), JSON.stringify({ id: 'r1', status: 'running', startedAt: '2026-01-01T00:00:00Z' }));
      writeFileSync(join(runsDir, 'r2.json'), JSON.stringify({ id: 'r2', status: 'success' }));
      const active = await findActiveRuns(tmp);
      assert.deepEqual(active, [{ projectId: 'app', runId: 'r1', startedAt: '2026-01-01T00:00:00Z' }]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('findNginxArtifacts detects configs and matching symlinks', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'deployed-nginx-'));
    try {
      const nginxDir = join(tmp, 'deployed');
      const sitesEnabledDir = join(tmp, 'sites-enabled');
      mkdirSync(nginxDir, { recursive: true });
      mkdirSync(sitesEnabledDir, { recursive: true });
      const confFile = join(nginxDir, 'app.example.com.conf');
      writeFileSync(confFile, 'server {}\n');
      let linked = false;
      try {
        symlinkSync(confFile, join(sitesEnabledDir, 'app.example.com.conf'));
        linked = true;
      } catch (err) {
        if (err.code !== 'EPERM') throw err;
      }
      const found = await findNginxArtifacts({ nginxDir, sitesEnabledDir });
      assert.deepEqual(found.files, [confFile]);
      if (linked) {
        assert.deepEqual(found.symlinks, [join(sitesEnabledDir, 'app.example.com.conf')]);
      } else {
        t.diagnostic('Skipped symlink assertion on Windows without symlink privilege');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('checkUserRemovalSafety blocks root and flags human accounts or shared units', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'deployed-user-'));
    try {
      const passwdPath = join(tmp, 'passwd');
      const unitsDir = join(tmp, 'systemd');
      mkdirSync(unitsDir, { recursive: true });
      writeFileSync(passwdPath, 'root:x:0:0::/root:/bin/bash\nalice:x:1000:1000::/home/alice:/bin/bash\ndeployed:x:995:995::/home/deployed:/bin/bash\n');
      writeFileSync(join(unitsDir, 'other.service'), '[Service]\nUser=deployed\n');
      assert.equal((await checkUserRemovalSafety('root', { passwdPath, unitsDir })).safe, false);
      assert.equal((await checkUserRemovalSafety('alice', { passwdPath, unitsDir })).safe, false);
      const shared = await checkUserRemovalSafety('deployed', { passwdPath, unitsDir });
      assert.equal(shared.safe, false);
      assert.deepEqual(shared.otherUnits, ['other.service']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('generateStrongPassword returns unique safe passwords and isPortAvailable detects busy port', async () => {
    const p1 = generateStrongPassword();
    const p2 = generateStrongPassword();
    assert.equal(p1.length, 16);
    assert.notEqual(p1, p2);
    assert.match(p1, /^[A-Za-z0-9_-]{16}$/u);

    const srv = createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      assert.equal(await isPortAvailable(port, '127.0.0.1'), false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
    assert.equal(await isPortAvailable(port, '127.0.0.1'), true);
  });
});

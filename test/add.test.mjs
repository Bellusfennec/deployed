import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAddedProject, renderAppNginx, renderDefaultRejectNginx } from '../src/add.mjs';

test('buildAddedProject builds docker-compose project with isolated user and TLS monitor', () => {
  const p = buildAddedProject({
    id: 'my-app',
    repo: 'git@github.com:org/my-app.git',
    branch: 'main',
    preset: 'docker-compose',
    domain: 'my-app.example',
    port: 8082,
    sshKey: '/etc/deployed/keys/my-app',
  });
  assert.equal(p.id, 'my-app');
  assert.equal(p.sshKey, '/etc/deployed/keys/my-app');
  assert.equal(p.autoDeploy, true);
  assert.equal(p.workdir, '/var/lib/deployed/work/my-app');
  assert.match(p.steps[0].run, /^sudo -u my-app-deploy /);
  assert.equal(p.monitor.tls.host, 'my-app.example');
  assert.equal(p.monitor.chain[0].url, 'http://127.0.0.1:8082/health');
  assert.equal(p.monitor.chain[1].url, 'https://my-app.example/health');
});

test('renderAppNginx toggles www redirect and IPv6 listeners', () => {
  const basic = renderAppNginx({ domain: 'app.example', port: 8081, includeWww: false, includeIpv6: false });
  assert.doesNotMatch(basic, /www\.app\.example/);
  assert.doesNotMatch(basic, /listen \[::\]/);
  assert.match(basic, /proxy_pass http:\/\/127\.0\.0\.1:8081;/);

  const full = renderAppNginx({ domain: 'app.example', port: 8081, includeWww: true, includeIpv6: true });
  assert.match(full, /server_name www\.app\.example;/);
  assert.match(full, /listen \[::\]:443 ssl http2;/);
});

test('renderDefaultRejectNginx toggles IPv6', () => {
  assert.doesNotMatch(renderDefaultRejectNginx({ includeIpv6: false }), /listen \[::\]/);
  assert.match(renderDefaultRejectNginx({ includeIpv6: true }), /ssl_reject_handshake on;/);
});

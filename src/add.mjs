import { execFile, spawnSync } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { chmod, chown, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import { normalizeConfig, readRawConfig, saveRawConfig } from './config.mjs';
import { currentIdentity, detectServiceUser, fixAll, probePath, resolveUserDetails } from './doctor.mjs';
import { remoteHead } from './git.mjs';

const execFileAsync = promisify(execFile);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/u;

export function buildAddedProject({
  id,
  name,
  repo,
  branch = 'main',
  preset = 'docker-compose',
  workdir,
  deployUser,
  deployScript,
  domain,
  port,
  sshKey,
}) {
  const project = {
    id,
    name: name || (domain ? `${id} (${domain})` : id),
    repo,
    branch: branch || 'main',
    pollSeconds: 30,
    autoDeploy: true,
    strategy: 'command',
    workdir: workdir || `/var/lib/deployed/work/${id}`,
  };
  if (sshKey) project.sshKey = sshKey;

  const user = deployUser || `${id}-deploy`;
  if (preset === 'docker-compose') {
    const script = deployScript || `/opt/apps/${id}/deploy/server/deploy-${id}.sh`;
    project.steps = [{ name: 'deploy', run: `sudo -u ${user} ${script} "$DEPLOY_SHA"` }];
  } else if (preset === 'node-releases') {
    project.strategy = 'releases';
    project.release = {
      dir: `/opt/apps/${id}/releases`,
      link: 'current',
      keep: 3,
      ...(port ? { health: { url: `http://127.0.0.1:${port}/health`, status: 200 } } : {}),
    };
    project.steps = [
      { name: 'install', run: 'npm ci' },
      { name: 'build', run: 'npm run build' },
    ];
  } else if (preset === 'node-inplace') {
    project.steps = [
      { name: 'build', run: `sudo -u ${user} /bin/sh -c 'cd /opt/apps/${id} && git pull --ff-only && npm ci && npm run build'` },
      { name: 'restart', run: `sudo systemctl restart ${id}` },
    ];
  } else {
    project.steps = [{ name: 'deploy', run: deployScript || `sudo -u ${user} /opt/apps/${id}/deploy.sh "$DEPLOY_SHA"` }];
  }

  if (domain && port) {
    project.monitor = {
      tls: { host: domain, port: 443, warnDays: 14 },
      chain: [
        { id: 'local', label: `local :${port}`, type: 'http', url: `http://127.0.0.1:${port}/health`, status: 200 },
        { id: 'public', label: domain, type: 'http', url: `https://${domain}/health`, status: 200 },
      ],
    };
  }
  return project;
}

export function renderDefaultRejectNginx({ includeIpv6 = false } = {}) {
  const v6 = includeIpv6 ? '    listen [::]:80 default_server;\n' : '';
  const v6s = includeIpv6 ? '    listen [::]:443 ssl http2 default_server;\n' : '';
  return `# Drops requests by direct IP or unknown Host header.
server {
    listen 80 default_server;
${v6}    server_name _;
    server_tokens off;
    return 444;
}

server {
    listen 443 ssl http2 default_server;
${v6s}    server_name _;
    server_tokens off;
    ssl_reject_handshake on;
}
`;
}

export function renderAppNginx({ domain, port, includeWww = false, includeIpv6 = false }) {
  const v6 = includeIpv6 ? '    listen [::]:80;\n' : '';
  const v6s = includeIpv6 ? '    listen [::]:443 ssl http2;\n' : '';
  const names = includeWww ? `${domain} www.${domain}` : domain;
  const wwwBlock = includeWww
    ? `
server {
    listen 443 ssl http2;
${v6s}    server_name www.${domain};
    server_tokens off;
    ssl_certificate     /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    return 301 https://${domain}$request_uri;
}
`
    : '';
  return `# Managed by deployed add — proxies ${domain} -> http://127.0.0.1:${port}
server {
    listen 80;
${v6}    server_name ${names};
    server_tokens off;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}
${wwwBlock}
server {
    listen 443 ssl http2;
${v6s}    server_name ${domain};
    server_tokens off;

    ssl_certificate     /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 1m;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
    }
}
`;
}

function nextFreePort(rawConfig, start = 8081) {
  const used = new Set();
  for (const p of rawConfig.projects ?? []) {
    for (const c of p.monitor?.chain ?? []) {
      const m = /:(\d{2,5})\//u.exec(c?.url ?? '');
      if (m) used.add(Number(m[1]));
    }
    const hm = /:(\d{2,5})\//u.exec(p.release?.health?.url ?? '');
    if (hm) used.add(Number(hm[1]));
  }
  let port = start;
  while (used.has(port)) port++;
  return port;
}

function hasGlobalIpv6() {
  const res = spawnSync('ip', ['-6', 'addr', 'show', 'scope', 'global'], { encoding: 'utf8' });
  return res.status === 0 && /inet6\s+/u.test(res.stdout || '');
}

async function hasWwwDns(domain) {
  try {
    const addrs = await resolve4(`www.${domain}`);
    return Array.isArray(addrs) && addrs.length > 0;
  } catch {
    return false;
  }
}

async function ensureSshDeployKey({ id, repo, branch, configDir, serviceDetails, rl }) {
  const probe = { id, repo, branch };
  try {
    await remoteHead(probe);
    console.log('   Repository is reachable without extra credentials.');
    return null;
  } catch {
    /* private repo or needs key */
  }

  const ans = (await rl.question('Repository requires auth. Generate a read-only SSH deploy key? (y/n) [y]: ')).trim().toLowerCase();
  if (ans && ans !== 'y' && ans !== 'yes') return null;

  const keysDir = join(configDir, 'keys');
  await mkdir(keysDir, { recursive: true });
  const keyPath = join(keysDir, id);
  const pubPath = `${keyPath}.pub`;
  if ((await probePath(keyPath)) === 'missing') {
    await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `deployed-${id}`, '-f', keyPath]);
  }
  if (serviceDetails?.uid != null && serviceDetails?.gid != null) {
    await chown(keysDir, 0, serviceDetails.gid).catch(() => {});
    await chmod(keysDir, 0o750).catch(() => {});
    await chown(keyPath, serviceDetails.uid, serviceDetails.gid).catch(() => {});
    await chmod(keyPath, 0o600).catch(() => {});
    await chown(pubPath, 0, serviceDetails.gid).catch(() => {});
    await chmod(pubPath, 0o644).catch(() => {});
  }
  const pubKey = (await readFile(pubPath, 'utf8')).trim();
  console.log('\nAdd this read-only Deploy Key in GitHub -> Repo -> Settings -> Deploy keys:');
  console.log(`\n  ${pubKey}\n`);
  await rl.question('Press Enter once added to test access...');

  try {
    await remoteHead({ id, repo, branch, sshKey: keyPath });
    console.log('   SSH deploy key verified!');
  } catch (err) {
    console.log(`   Warning: test failed (${err.message}). Keeping sshKey=${keyPath} in config.`);
  }
  return keyPath;
}

export async function runAdd(configPath, { binPath = null } = {}) {
  const absConfig = resolve(configPath);
  if ((await probePath(absConfig)) !== 'ok') {
    throw new Error(`Config not found at ${absConfig}. Run "sudo deployed init --config ${absConfig}" first.`);
  }
  const raw = await readRawConfig(absConfig);
  const existingIds = new Set((raw.projects ?? []).map((p) => p.id));
  const id = currentIdentity();
  const isLinuxRoot = process.platform !== 'win32' && id.isRoot;
  const serviceUser = isLinuxRoot ? await detectServiceUser(null, '/etc/systemd/system/deployed.service') : null;
  const serviceDetails = isLinuxRoot ? await resolveUserDetails(serviceUser).catch(() => null) : null;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (label, def = '') => {
    const suffix = def !== '' ? ` [${def}]` : '';
    const v = (await rl.question(`${label}${suffix}: `)).trim();
    return v || String(def);
  };

  try {
    console.log('\n== Add a project to deployed\n');
    let projectId = '';
    while (true) {
      projectId = (await ask('Project ID (lowercase, digits, -)')).toLowerCase();
      if (!ID_RE.test(projectId)) {
        console.log('   Use lowercase letters, digits, and dashes only.');
        continue;
      }
      if (existingIds.has(projectId)) {
        console.log(`   Project "${projectId}" already exists.`);
        continue;
      }
      break;
    }

    const repo = await ask('Git repository URL (SSH or HTTPS)');
    const branch = await ask('Branch', 'main');
    const preset = await ask('Preset (docker-compose / node-releases / node-inplace / custom)', 'docker-compose');
    const domain = (await ask('Domain (leave empty to skip nginx/TLS)', '')).toLowerCase();
    const defaultPort = nextFreePort(raw);
    const portRaw = domain ? await ask('Local port', String(defaultPort)) : '';
    const port = portRaw ? Number(portRaw) : null;
    const deployUser = await ask('Isolated deploy user', `${projectId}-deploy`);
    const sshKey = await ensureSshDeployKey({
      id: projectId,
      repo,
      branch,
      configDir: dirname(absConfig),
      serviceDetails,
      rl,
    });

    const project = buildAddedProject({ id: projectId, repo, branch, preset, deployUser, domain, port, sshKey });
    raw.projects = [...(raw.projects ?? []), project];
    raw.concurrency = raw.concurrency ?? 1;

    // Validate before writing
    const normalized = normalizeConfig(raw, absConfig);
    const backupPath = `${absConfig}.bak-${Date.now()}`;
    await copyFile(absConfig, backupPath);
    await saveRawConfig(absConfig, raw);
    console.log(`\n   Saved ${absConfig} (backup: ${backupPath})`);

    if (isLinuxRoot) {
      if (deployUser !== 'root' && spawnSync('id', [deployUser], { stdio: 'ignore' }).status !== 0) {
        await execFileAsync('useradd', ['-r', '-m', '-d', `/var/lib/${deployUser}`, '-s', '/bin/bash', deployUser]);
        console.log(`   Created user ${deployUser}`);
      }
      if (preset === 'docker-compose' && spawnSync('getent', ['group', 'docker'], { stdio: 'ignore' }).status === 0) {
        await execFileAsync('usermod', ['-aG', 'docker', deployUser]).catch(() => {});
      }

      if (domain && port) {
        await mkdir('/var/www/certbot', { recursive: true });
        const includeIpv6 = hasGlobalIpv6();
        const rejectAvail = '/etc/nginx/sites-available/00-default-reject.conf';
        if ((await probePath(rejectAvail)) === 'missing') {
          await writeFile(rejectAvail, renderDefaultRejectNginx({ includeIpv6 }));
          await symlink(rejectAvail, '/etc/nginx/sites-enabled/00-default-reject.conf').catch(() => {});
        }
        const includeWww = await hasWwwDns(domain);
        const siteAvail = `/etc/nginx/sites-available/${projectId}.conf`;
        const siteEnabled = `/etc/nginx/sites-enabled/${projectId}.conf`;
        const certFile = `/etc/letsencrypt/live/${domain}/fullchain.pem`;
        if ((await probePath(certFile)) === 'missing' && spawnSync('which', ['certbot'], { stdio: 'ignore' }).status === 0) {
          const names = includeWww ? `${domain} www.${domain}` : domain;
          await writeFile(siteAvail, `server {\n    listen 80;\n${includeIpv6 ? '    listen [::]:80;\n' : ''}    server_name ${names};\n    location /.well-known/acme-challenge/ { root /var/www/certbot; }\n    location / { return 404; }\n}\n`);
          await symlink(siteAvail, siteEnabled).catch(() => {});
          await execFileAsync('nginx', ['-t']);
          await execFileAsync('systemctl', ['reload', 'nginx']);
          const args = ['certonly', '--webroot', '-w', '/var/www/certbot', '-d', domain];
          if (includeWww) args.push('-d', `www.${domain}`);
          args.push('--deploy-hook', 'systemctl reload nginx', '--non-interactive', '--agree-tos', '--register-unsafely-without-email');
          spawnSync('certbot', args, { stdio: 'inherit' });
        }
        if ((await probePath(certFile)) === 'ok') {
          await writeFile(siteAvail, renderAppNginx({ domain, port, includeWww, includeIpv6 }));
          await symlink(siteAvail, siteEnabled).catch(() => {});
          await execFileAsync('nginx', ['-t']);
          await execFileAsync('systemctl', ['reload', 'nginx']);
          console.log(`   Enabled HTTPS nginx site for https://${domain}`);
        }
      }

      await fixAll(normalized, {
        serviceUser,
        configPath: absConfig,
        binPath: binPath || resolve(import.meta.dirname, '..', 'bin', 'deployed.mjs'),
      });
    } else {
      console.log('   Run "sudo deployed doctor --fix" on the server to apply sudoers and permissions.');
    }
    console.log(`\nDone! Project "${projectId}" is configured.`);
  } finally {
    rl.close();
  }
}

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { FleetManager } from '../src/fleet.mjs';

test('FleetManager polls remote nodes with Bearer token and aggregates online/offline totals', async () => {
  const seenAuth = [];
  const server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization || '');
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/api/monitor/summary')) {
      res.end(JSON.stringify({ level: 'ok', title: 'All healthy' }));
    } else if (req.url?.startsWith('/api/projects')) {
      res.end(JSON.stringify([{ id: 'web', name: 'Web', busy: 'idle', lastRun: { status: 'success' }, deployed: { sha: 'abcdef1234' } }]));
    } else if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: { current: '1.0.50' } }));
    } else if (req.url?.startsWith('/api/monitor/data')) {
      res.end(JSON.stringify({ host: { load1: 0.25 } }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();

  try {
    const fleet = new FleetManager({
      config: {
        fleet: {
          pollSeconds: 30,
          nodes: [
            { id: 'remote-ok', name: 'Remote OK', url: `http://127.0.0.1:${port}`, token: 'secret-tok', tags: ['prod'] },
            { id: 'remote-down', name: 'Remote Down', url: 'http://127.0.0.1:1', token: null, tags: [] },
          ],
        },
      },
      scheduler: { list: async () => [] },
    });

    const snap = await fleet.pollNow();
    assert.equal(snap.totals.nodes, 3); // local + 2 remote
    assert.equal(snap.totals.online, 2); // local + remote-ok
    assert.equal(snap.totals.offline, 1); // remote-down
    assert.equal(snap.totals.projects, 1);

    const okNode = snap.nodes.find((n) => n.id === 'remote-ok');
    assert.equal(okNode?.status, 'ok');
    assert.equal(okNode?.version, '1.0.50');
    assert.equal(okNode?.projects[0]?.deployedSha, 'abcdef1');

    const downNode = snap.nodes.find((n) => n.id === 'remote-down');
    assert.equal(downNode?.status, 'offline');
    assert.ok(downNode?.error);

    assert.ok(seenAuth.every((h) => h === 'Bearer secret-tok'));
    fleet.stop();
  } finally {
    server.close();
  }
});

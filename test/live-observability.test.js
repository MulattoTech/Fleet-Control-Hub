'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {makeServer} = require('../src/server');

test('Fleet Overview is the home page with a first-party live activity section and direct Grafana link', async t => {
  const server = makeServer({port: 48731, remote: null});
  await new Promise(resolve => server.listen(48731, '127.0.0.1', resolve));
  t.after(() => server.close());
  const response = await fetch('http://127.0.0.1:48731/', {redirect: 'manual'});
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /id="observability-metrics"/);
  assert.match(html, /127\.0\.0\.1:18731\/mission-control\/grafana\/d\/fleet-atlas\//);
  assert.doesNotMatch(html, /20800|Codex turns and agent stats/);
  const browserCode = readFileSync(require.resolve('../public/workspace.js'), 'utf8');
  assert.match(browserCode, /\/fleet\/api\/state/);
});

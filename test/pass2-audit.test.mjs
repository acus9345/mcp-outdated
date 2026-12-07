// Regression tests for Pass-2 audit findings:
// 1. Quote-preserving redaction in whole-command strings and redactValue().
// 2. Split "--header" "Authorization: Bearer" <secret> redaction.
// 3. Single-line / minified configs hide lines with sibling server secrets in --pin --show-args.
// 4. Quoted/padded explicit command + args resolution, verified quoted space paths, and
//    commandWords() not crossing flags/paths/URLs into .exe arguments.
// 5. Duplicate --config deduping and empty --fail-on usage error.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startRegistry, makeTree, run } from './helpers.mjs';
import { resolveServer, HIDDEN } from '../src/resolve.js';
import { redactArgs, redactValue } from '../src/redact.js';

let reg;
before(async () => { reg = await startRegistry(); });
after(() => reg.close());

const noFiles = { exists: () => false };
const base = (h) => ['--home', h, '--project', makeTree({}), '--npm-registry', reg.url, '--pypi-url', reg.url, '--no-color'];

test('quote-eating in redactValue/redactArgList never leaks subsequent secrets', async () => {
  assert.equal(redactValue('"https://api.example.com/v1?key=LEAKq"'), '"https://api.example.com/v1?key=***"');
  assert.equal(redactValue('API_KEY="spaced LEAK" --next'), 'API_KEY=*** --next');
  assert.equal(redactValue('"Authorization: Bearer LEAKb"'), '"Authorization: Bearer ***"');

  const cmd1 = 'npx -y pkg --endpoint "https://api.example.com/v1?key=LEAK1" --api-key plainSECRET1';
  const cmd2 = 'npx -y pkg --env "API_KEY=LEAK2" --api-key plainSECRET2';
  const cmd3 = 'npx -y pkg --header "X-Custom: Bearer LEAK3" --api-key plainSECRET3';
  const cmd4 = 'C:\\Program Files\\My Server\\server.exe --api-key plainSECRET4';
  for (const cmd of [cmd1, cmd2, cmd3, cmd4]) {
    const out = redactArgs(['/c', cmd]);
    assert.doesNotMatch(out.join(' '), /LEAK|plainSECRET/i, cmd);
  }

  const h = makeTree({
    '.cursor/mcp.json': JSON.stringify({
      mcpServers: {
        a: { command: 'cmd', args: ['/c', cmd1] },
        b: { command: 'cmd', args: ['/c', cmd2] },
        c: { command: cmd3 },
      },
    }, null, 2) + '\n',
  });
  for (const extra of [['--show-args'], ['--show-args', '--json']]) {
    const r = await run([...base(h), ...extra]);
    assert.doesNotMatch(r.stdout + r.stderr, /LEAK|plainSECRET/i, extra.join(' '));
  }
});

test('split "--header" "Authorization: Bearer" <secret> redacts the following token', () => {
  assert.deepEqual(
    redactArgs(['--header', 'Authorization: Bearer', 'plainSECRET', '--port', '8080']),
    ['--header', 'Authorization: ***', '***', '--port', '8080'],
  );
  assert.deepEqual(
    redactArgs(['-H', 'Proxy-Authorization: Basic', 'dXNlcjpwYXNz']),
    ['-H', 'Proxy-Authorization: ***', '***'],
  );
});

test('--pin --dry-run --show-args redacts single-line diffs containing sibling server secrets', async () => {
  const singleLine = '{"mcpServers":{"a":{"command":"npx","args":["-y","pkg"]},"b":{"command":"npx","args":["-y","pkg@3.2.1","--api-key","siblingSECRET"]}}}\n';
  const h = makeTree({ '.cursor/mcp.json': singleLine });
  const r = await run([...base(h), '--pin', '--dry-run', '--show-args']);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /siblingSECRET/);
  assert.match(r.stdout, /\(line not shown:/);
});

test('quoted/padded explicit commands resolve launchers and commandWords stops before .exe arguments', () => {
  assert.deepEqual(resolveServer({ command: '"npx"', args: ['-y', 'pkg'] }, noFiles).name, 'pkg');
  assert.deepEqual(resolveServer({ command: '"C:\\nodejs\\npx.cmd"', args: ['-y', 'pkg@1.0.0'] }, noFiles).version, '1.0.0');
  assert.deepEqual(resolveServer({ command: ' npx ', args: ['-y', 'pkg'] }, noFiles).name, 'pkg');

  const quotedExe = resolveServer(
    { command: '"C:\\Program Files\\My Server\\run me.exe"', args: ['--flag'] },
    { exists: (p) => p === 'C:\\Program Files\\My Server\\run me.exe' },
  );
  assert.equal(quotedExe.kind, 'local');
  assert.equal(quotedExe.display, 'run me');

  const quotedWhole = resolveServer(
    { command: '"C:\\Program Files\\My Server\\run me.exe"' },
    { exists: (p) => p === 'C:\\Program Files\\My Server\\run me.exe' },
  );
  assert.equal(quotedWhole.kind, 'local');
  assert.equal(quotedWhole.display, 'run me');

  // Loop 2 must not cross flags, paths, or URLs to pick up an argument's .exe basename.
  for (const [cmd, want] of [
    ['C:\\Program Files\\My App\\tool --config C:\\Secrets\\plainSECRET.exe', 'program'],
    ['C:\\Program Files\\My App\\tool.exe --config C:\\Secrets\\plainSECRET.exe', 'tool'],
    ['C:\\Program Files\\My App\\tool /tmp/plainSECRET.exe', 'program'],
    ['C:\\Program Files\\My App\\tool https://evil.example/plainSECRET.exe', 'program'],
    ['C:\\Program Files\\My App\\tool https://evil.example/npx', 'program'],
  ]) {
    const r = resolveServer({ command: cmd }, noFiles);
    assert.equal(r.kind, 'local', cmd);
    assert.equal(r.display, want, cmd);
    assert.doesNotMatch(r.display, /plainSECRET|npx/i, cmd);
  }
});

test('duplicate --config paths are deduplicated and empty --fail-on exits 2', async () => {
  const h = makeTree({ 'cfg.json': '{"mcpServers":{"a":{"command":"npx","args":["-y","pkg"]}}}\n' });
  const cfgPath = path.join(h, 'cfg.json');
  const relPath = path.relative(process.cwd(), cfgPath);

  const r = await run(['--config', cfgPath, '--config', relPath, '--npm-registry', reg.url, '--pin', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.configs.length, 1);
  assert.equal(out.servers.length, 1);
  assert.deepEqual(out.warnings, []);
  assert.equal(out.pin.files[0].written, true);

  for (const bad of [['--fail-on', ''], ['--fail-on', ' , ']]) {
    const u = await run(bad);
    assert.equal(u.code, 2, bad.join(' '));
    assert.match(u.stderr, /--fail-on needs at least one category/);
  }
});

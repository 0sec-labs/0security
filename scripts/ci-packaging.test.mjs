import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const root = new URL('..', import.meta.url).pathname;
const read = path => readFileSync(join(root, path), 'utf8');
const version = JSON.parse(read('packages/cli/package.json')).version;
test('Jenkins library export creates standard layout and exactly copies canonical trusted scripts', t => {
  const dir = mkdtempSync(join(tmpdir(), '0-jenkins-package-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const out = join(dir, 'export');
  execFileSync('sh', [join(root, 'deploy/ci/packaging/package-jenkins-library.sh'), out]);
  assert.equal(readFileSync(join(out, 'resources/0security/VERSION'), 'utf8').trim(), version);
  for (const file of ['install.sh', '0-ci-scan.sh', '0-ci-publish.sh']) assert.equal(readFileSync(join(out, 'resources/0security', file), 'utf8'), read(file === 'install.sh' ? file : `deploy/ci/scripts/${file}`));
  assert.equal(readFileSync(join(out, 'vars/zeroSecurity.groovy'), 'utf8'), read('deploy/ci/jenkins-library/vars/zeroSecurity.groovy'));
  assert.equal(readFileSync(`${out}.tar.gz.sha256`, 'utf8').trim().split(/\s+/)[0], createHash('sha256').update(readFileSync(`${out}.tar.gz`)).digest('hex'));
  assert.notEqual(spawnSync('sh', [join(root, 'deploy/ci/packaging/package-jenkins-library.sh'), out]).status, 0);
});
test('Jenkins library keeps the publisher separate from the scan', () => {
  const library = read('deploy/ci/jenkins-library/vars/zeroSecurity.groovy');
  assert.match(library, /env.NODE_NAME == scanNode/); assert.match(library, /finally \{ deleteDir\(\) \}/);
  assert.ok(library.indexOf("node(config.publishLabel)") < library.indexOf('credentialsId: config.bitbucketCredential'));
});
test('packaging shell entrypoint parses as POSIX sh', () => {
  assert.equal(spawnSync('sh', ['-n', join(root, 'deploy/ci/packaging/package-jenkins-library.sh')]).status, 0);
});

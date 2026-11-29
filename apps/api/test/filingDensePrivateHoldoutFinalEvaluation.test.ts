import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { canonicalJson, canonicalSha256 } from '../evaluation/filingDense/canonical.js';
import { DENSE_EVAL_CATEGORIES, DENSE_EVAL_LARGE_PROFILE_ID, DENSE_EVAL_SMALL_PROFILE_ID, DenseEvaluationError,
  type DenseEvalDatasetPayload, type DenseEvalEntry, type DenseEvalSplit } from '../evaluation/filingDense/contracts.js';
import { consumeSyntheticFinalEvaluation as execute } from '../evaluation/filingDense/privateHoldoutAccess.js';
import type { SyntheticExecutionTrust } from '../evaluation/filingDense/privateHoldoutFinalAuthorization.js';

const sentinel = 'SYNTHETIC_PRIVATE_FINAL_SENTINEL';
const releaseId = 'synthetic-release';
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const finalKey = generateKeyPairSync('ed25519'), sealKey = generateKeyPairSync('ed25519');
const der = (key: typeof finalKey) => key.publicKey.export({ format: 'der', type: 'spki' });
let sequence = 0;

function entries(split: DenseEvalSplit, count: number): DenseEvalEntry[] {
  return Array.from({ length: count }, (_, i) => {
    const company = { corpCode: String(i % 2 + 1).padStart(8, '0'), symbol: String(i % 2 + 1).padStart(6, '0') };
    return {
      queryId: (split === 'dev' ? 'DEV-' : 'HOLD-') + String(i + 1).padStart(3, '0'),
      queryText: sentinel + i, split, categories: DENSE_EVAL_CATEGORIES, company,
      reportFamily: 'annual', evidenceModality: 'table', currentEffectiveCorrection: false,
      evidenceGroups: [{ evidenceGroupId: 'G1', grade: 2, acceptableChunks: [{
        ...company, provider: 'opendart-fss', receiptNumber: '00000000000000', documentId: 'synthetic',
        chunkId: 'mock-' + i, contentHash: hash('mock-content'), representationFingerprint: hash('mock-rep'),
        parserVersion: 'test', chunkerVersion: 'test', schemaVersion: 'test',
        sectionPath: [sentinel], locator: { ordinal: i },
      }] }],
      review: { status: split === 'dev' ? 'reviewed' : 'sealed', reviewRoundCount: split === 'dev' ? 1 : 2,
        reviewedAt: '2000-01-01T00:00:00Z', reviewerRoleId: 'synthetic-review' },
    };
  });
}

function fixture(split: DenseEvalSplit, rows: DenseEvalEntry[]) {
  const payload: DenseEvalDatasetPayload = { datasetId: 'dense-eval-v1', schemaVersion: 'dense-eval-dataset@1',
    split, targetCount: split === 'dev' ? 40 : 20, entries: rows };
  const canonicalHash = canonicalSha256(payload);
  const bytes = JSON.stringify({ payload, canonicalHash });
  return { bytes, digest: { canonicalHash, fileSha256: hash(bytes) } };
}

async function setup(t: TestContext) {
  const temp = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'synthetic-final-'));
  t.after(async () => {
    await fs.rm(temp, { recursive: true, force: true });
    await assert.rejects(fs.lstat(temp), { code: 'ENOENT' });
  });
  const repositoryRoot = join(temp, 'repo'), privateRoot = join(temp, 'private');
  const file = (split: DenseEvalSplit) => join(privateRoot, releaseId, split, 'dataset.json');
  const dev = fixture('dev', entries('dev', 40)), holdout = fixture('holdout', entries('holdout', 20));
  await fs.mkdir(join(repositoryRoot, '.git'), { recursive: true });
  for (const [split, data] of [['dev', dev], ['holdout', holdout]] as const) {
    await fs.mkdir(dirname(file(split)), { recursive: true });
    await fs.writeFile(file(split), data.bytes);
  }
  function permit(overrides: Partial<SyntheticExecutionTrust> = {}) {
    const n = ++sequence;
    const binding = { finalApprovalId: 'approval-' + n, runId: 'run-' + n, releaseId, sealedVersionId: 'v1',
      sealApprovalId: 'seal-1', sealManifestSha256: hash('seal manifest'), releaseGeneration: 1,
      devFileSha256: dev.digest.fileSha256, devCanonicalHash: dev.digest.canonicalHash,
      holdoutFileSha256: holdout.digest.fileSha256, holdoutCanonicalHash: holdout.digest.canonicalHash,
      codeRevision: 'a'.repeat(40), evaluationConfigSha256: hash('offline test config'),
      notBefore: '2000-01-01T00:00:00Z', expiresAt: '2000-01-02T00:00:00Z', ...overrides };
    const manifest = { ...binding, schema: 'private-holdout-final-evaluation@1', purpose: 'final-evaluation',
      executionMode: 'synthetic-offline@1', maxExecutions: 1 };
    const input = signed(Buffer.from(canonicalJson(manifest)));
    const trust: SyntheticExecutionTrust = { ...binding, now: binding.notBefore, manifestSha256: hash(input.manifest),
      finalPublicKeySpkiDer: der(finalKey), sealPublicKeySha256: hash(der(sealKey)), privateRoot, repositoryRoot };
    return { manifest, input, trust };
  }
  return { temp, repositoryRoot, file, permit, holdout };
}

function signed(manifest: Buffer, key = finalKey) {
  return { manifest, signature: sign(null, manifest, key.privateKey) };
}

async function deny(operation: ReturnType<typeof execute>) {
  await assert.rejects(operation, (e: unknown) => {
    assert.ok(e instanceof DenseEvaluationError);
    assert.equal(e.code, 'PRIVATE_HOLDOUT_FINAL_EVALUATION_DENIED');
    assert.equal(e.message, e.code);
    assert.equal(e.stack, e.name + ': ' + e.code);
    assert.equal(e.cause, undefined);
    assert.ok(!JSON.stringify(e).includes(sentinel));
    return true;
  });
}

// Observe built-ins only in this isolated test process; production accepts no hooks.
function observe(t: TestContext, onFrozenHoldout?: (envelope: { payload: DenseEvalDatasetPayload }) => void) {
  const original = Object.freeze;
  const freeze = t.mock.method(Object, 'freeze', (value: { payload?: DenseEvalDatasetPayload }) => {
    const result = original(value);
    if (value?.payload?.split === 'holdout') onFrozenHoldout?.({ payload: value.payload });
    return result;
  });
  const opened = t.mock.method(fs, 'open');
  syncBuiltinESMExports();
  t.after(() => { opened.mock.restore(); freeze.mock.restore(); syncBuiltinESMExports(); });
  return opened.mock;
}

test('consumes the originally verified frozen snapshots once; preflight still blocks real execution', async t => {
  const { file, permit } = await setup(t);
  const { input, trust } = permit();
  let replaced = 0;
  const opens = observe(t, ({ payload }) => {
    const row = payload.entries[0]!, pin = row.evidenceGroups[0]!.acceptableChunks[0]!;
    for (const obj of [payload, payload.entries, row, row.review, pin, pin.sectionPath, pin.locator]) {
      assert.ok(Object.isFrozen(obj));
    }
    assert.throws(() => Object.assign(row, { queryText: 'replacement' }), TypeError);
    writeFileSync(file('holdout'), sentinel);
    replaced++;
  });
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(k => t.mock.method(console, k, () => {}));
  const result = await execute(input, trust);
  assert.equal(replaced, 1);
  assert.deepEqual(opens.calls.map(c => c.arguments[0]), [file('dev'), file('holdout')]);
  assert.deepEqual(result, { finalApprovalId: trust.finalApprovalId, runId: trust.runId, releaseId,
    devCount: 40, holdoutCount: 20, consumedCount: 60, benchmarkPreflightReady: false, benchmarkStatus: 'NOT_RUN',
    coverageWarnings: ['CORRECTION_TARGET_NOT_MET', 'REPORT_FAMILY_TARGET_NOT_MET', 'MODALITY_TARGET_NOT_MET'],
    benchmarkBlockers: ['PROFILE_NOT_REGISTERED:' + DENSE_EVAL_SMALL_PROFILE_ID, 'PROFILE_NOT_REGISTERED:' + DENSE_EVAL_LARGE_PROFILE_ID,
      'PRODUCTION_DATABASE_GUARD', 'LIVE_BUDGET_NOT_APPROVED', 'PRICING_SNAPSHOT_MISSING', 'BENCHMARK_CONFIG_INVALID',
      'HOST_METADATA_MISSING', 'LARGE_CALIBRATION_NOT_VERIFIED', 'PROFILE_SCOPE_NOT_READY', 'PERFORMANCE_FIXTURE_BELOW_40K'] });
  await deny(execute(input, trust));
  assert.ok(logs.every(l => l.mock.callCount() === 0));
});

test('missing, seal-only, wrong key, malformed signature or manifest digest never opens a dataset', async t => {
  const { permit } = await setup(t);
  const { input, trust } = permit();
  const opened = observe(t);
  await deny(execute({ finalEvaluationAuthorized: true } as never, trust));
  await deny(execute(signed(input.manifest, sealKey), trust));
  await deny(execute(input, { ...trust, finalPublicKeySpkiDer: der(sealKey) }));
  await deny(execute(signed(input.manifest, sealKey), { ...trust, finalPublicKeySpkiDer: der(sealKey) }));
  await deny(execute(input, { ...trust, finalPublicKeySpkiDer: Buffer.concat([der(finalKey), Buffer.from([0])]) }));
  for (const signature of [Buffer.alloc(63), Buffer.alloc(64), Buffer.alloc(65)]) await deny(execute({ ...input, signature }, trust));
  await deny(execute(input, { ...trust, manifestSha256: hash('wrong') }));
  assert.equal(opened.callCount(), 0);
  assert.equal((await execute(input, trust)).consumedCount, 60);
});

test('even freshly signed and pinned bytes must have the exact canonical UTF-8 shape and offline purpose', async t => {
  const { permit } = await setup(t);
  const { manifest, input, trust } = permit();
  const altered = [
    ...[{ purpose: 'seal-transition' }, { schema: 'wrong' }, { executionMode: 'live' }, { maxExecutions: 2 },
      { maxExecutions: '1' }, { runId: undefined }, { extra: sentinel }].map(p => Buffer.from(canonicalJson({ ...manifest, ...p }))),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input.manifest]), Buffer.from([0xff]), Buffer.alloc(4097),
    Buffer.from(input.manifest.toString().replace('{', '{"purpose":"final-evaluation",')), Buffer.from(JSON.stringify(manifest, null, 2)),
  ];
  const opened = observe(t);
  for (const raw of altered) await deny(execute(signed(raw), { ...trust, manifestSha256: hash(raw) }));
  assert.equal(opened.callCount(), 0);
});

test('all release, seal, split, code, config and run bindings come from independent expectations', async t => {
  const { permit } = await setup(t);
  const { trust, input } = permit(), opened = observe(t);
  for (const key of ['finalApprovalId', 'runId', 'releaseId', 'sealedVersionId', 'sealApprovalId', 'sealManifestSha256',
    'devCanonicalHash', 'devFileSha256', 'holdoutCanonicalHash', 'holdoutFileSha256', 'evaluationConfigSha256',
    'releaseGeneration', 'codeRevision', 'notBefore', 'expiresAt'] as const) {
    const v = trust[key];
    const other = typeof v === 'number' ? v + 1 : v.length === 64 ? hash('different') : v.length === 40 ? 'b'.repeat(40)
      : key === 'notBefore' ? '1999-01-01T00:00:00Z' : key === 'expiresAt' ? '2001-01-01T00:00:00Z' : 'other-id';
    await deny(execute(input, { ...trust, [key]: other }));
  }
  for (const p of [{ runId: '../bad' }, { sealedVersionId: '' }, { releaseGeneration: 0 },
    { releaseGeneration: 1.5 }, { codeRevision: 'ABC' }, { devCanonicalHash: 'bad' }, { notBefore: '2000-02-30T00:00:00Z' }]) {
    const bad = permit(p);
    await deny(execute(bad.input, bad.trust));
  }
  assert.equal(opened.callCount(), 0);
});

test('uses strict UTC seconds and the half-open execution window', async t => {
  const { permit } = await setup(t);
  for (const now of ['1999-12-31T23:59:59Z', '2000-01-02T00:00:00Z', '2000-01-03T00:00:00Z', 'invalid']) {
    const { input, trust } = permit();
    await deny(execute(input, { ...trust, now }));
  }
  for (const now of ['2000-01-01T00:00:00Z', '2000-01-01T23:59:59Z']) {
    const { input, trust } = permit();
    assert.equal((await execute(input, { ...trust, now })).consumedCount, 60);
  }
});

test('captures trusted roots and approved digests once before async I/O', async t => {
  const { permit } = await setup(t);
  const { input, trust } = permit();
  let reads = 0;
  const moving = { ...trust, get privateRoot() { return ++reads === 1 ? trust.privateRoot : sentinel; } };
  const op = execute(input, moving);
  moving.holdoutFileSha256 = hash('changed');
  input.manifest.fill(0);
  assert.equal((await op).consumedCount, 60);
  assert.equal(reads, 1);
});

test('one concurrent winner; cloning, reusing either identifier or retrying cannot reacquire the run', async t => {
  const { permit } = await setup(t);
  const { input, trust } = permit();
  const first = execute(input, trust);
  await deny(execute(structuredClone(input), { ...trust }));
  assert.equal((await first).consumedCount, 60);
  for (const p of [{ finalApprovalId: trust.finalApprovalId }, { runId: trust.runId }]) {
    const reused = permit(p);
    await deny(execute(reused.input, reused.trust));
  }
  const next = permit();
  assert.equal((await execute(next.input, next.trust)).consumedCount, 60);
});

test('missing private data cannot fall back to a repository copy or retry after repair', async t => {
  const { file, permit, repositoryRoot, holdout } = await setup(t);
  const { input, trust } = permit();
  const fallback = join(repositoryRoot, 'evaluation/fixtures/dense-eval-v1/holdout/dataset.json');
  await fs.mkdir(dirname(fallback), { recursive: true });
  await fs.rename(file('holdout'), fallback);
  let consumed = 0;
  const opens = observe(t, () => consumed++);
  await deny(execute(input, trust));
  await fs.writeFile(file('holdout'), holdout.bytes);
  await deny(execute(input, trust));
  assert.deepEqual(opens.calls.map(c => c.arguments[0]), [file('dev')]);
  assert.equal(consumed, 0);
});

test('repository overlap, links, changed bytes and wrong approved digests deny before consumption', async t => {
  const { permit, file, temp, repositoryRoot } = await setup(t);
  let frozen = 0;
  observe(t, () => frozen++);
  const initial = permit();
  await deny(execute(initial.input, { ...initial.trust, privateRoot: repositoryRoot }));
  for (const field of ['devCanonicalHash', 'devFileSha256', 'holdoutCanonicalHash', 'holdoutFileSha256'] as const) {
    const p = permit({ [field]: hash('wrong') });
    await deny(execute(p.input, p.trust));
  }
  const original = join(temp, 'original');
  await fs.rename(file('holdout'), original);
  for (const link of [fs.symlink, fs.link]) {
    await link(original, file('holdout'));
    const p = permit();
    await deny(execute(p.input, p.trust));
    await fs.unlink(file('holdout'));
  }
  await fs.writeFile(file('holdout'), sentinel);
  const changed = permit();
  await deny(execute(changed.input, changed.trust));
  assert.equal(frozen, 0);
});

test('bounded process-local reservation fails closed without evicting or exposing reset', async t => {
  const { permit, temp } = await setup(t);
  const opened = observe(t);
  // Exhaust the finite budget with valid permits whose private root is missing.
  for (let i = 0; i < 256; i++) {
    const { input, trust } = permit();
    await deny(execute(input, { ...trust, privateRoot: join(temp, 'missing') }));
  }
  const next = permit();
  await deny(execute(next.input, next.trust));
  assert.equal(opened.callCount(), 0);
});

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { canonicalJson, canonicalSha256 } from '../evaluation/filingDense/canonical.js';
import { DENSE_EVAL_CATEGORIES, DenseEvaluationError, type DenseEvalDatasetEnvelope,
  type DenseEvalDatasetPayload, type DenseEvalEntry, type DenseEvalSplit } from '../evaluation/filingDense/contracts.js';
import { DEFAULT_LIVE_CALL_BUDGET, runBenchmarkPreflight } from '../evaluation/filingDense/preflight.js';
import { consumeSyntheticFinalEvaluation as offline, rehearseSyntheticRunner as replay } from '../evaluation/filingDense/privateHoldoutAccess.js';
import { emitReviewedSyntheticAggregate as emit, prepareSyntheticAggregate as prepare } from '../evaluation/filingDense/privateHoldoutSyntheticAggregateExport.js';
import { verifyReplayAuthorization } from '../evaluation/filingDense/privateHoldoutSyntheticRunnerAuthorization.js';
import { replaySyntheticResponses } from '../evaluation/filingDense/privateHoldoutSyntheticRunnerReplay.js';
import { FILING_DENSE_PROFILES } from '../src/filingIntelligence/dense/profile.js';

const secret = 'SYNTHETIC_I2BS_PRIVATE_SENTINEL';
const mode = 'synthetic-only', family = 'synthetic-family', versionId = 'synthetic-version', generation = 3;
const releaseId = 'synthetic-release', codeRevision = 'c'.repeat(40);
const now = '2000-01-01T00:00:00Z', expiresAt = '2000-01-02T00:00:00Z';
const encode = (value: unknown) => Buffer.from(canonicalJson(value));
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const replayKey = generateKeyPairSync('ed25519'), offlineKey = generateKeyPairSync('ed25519');
const sealKey = generateKeyPairSync('ed25519'), exportKey = generateKeyPairSync('ed25519');
const der = (key: typeof replayKey) => key.publicKey.export({ format: 'der', type: 'spki' });
const signed = (manifest: Buffer, key = replayKey) => ({ manifest, signature: sign(null, manifest, key.privateKey) });
const profiles = [FILING_DENSE_PROFILES.openAiSmall1536, FILING_DENSE_PROFILES.openAiLargeReduced1536]
  .map(p => ({ profileId: p.profileId, profileFingerprint: p.profileFingerprint, requestedModel: p.modelId, responseModel: p.modelId }));
const config = { schema: 'synthetic-replay-config@1', topK: 20, profiles: profiles.map(p => ({ ...p, dimensions: 1536 })) };
const configSha256 = canonicalSha256(config);
const release = { mode, releaseId, versionId, generation };
let serial = 0;
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
// Detach all aliases so a mutation of a response cannot also change the inventory or independent oracle.
function detach<T>(data: T): Mutable<T> { return JSON.parse(JSON.stringify(data)); }

function document(companyIndex: number, part: number) {
  const n = 2 * companyIndex + part + 1, company = { corpCode: '0000000' + (companyIndex + 1), symbol: '00000' + (companyIndex + 1) };
  const documentId = String(n), receiptNumber = '0000000000000' + n, representationFingerprint = sha('rep-' + n);
  const chunks = Array.from({ length: part === 0 ? 11 : 10 }, (_, ordinal) => {
    const chunkRowId = String(n * 100 + ordinal);
    const locator = { entryName: 'mock.xml', firstBlockOrdinal: ordinal, lastBlockOrdinal: ordinal,
      tableId: 'mock-table', rowRange: [ordinal + 2, ordinal + 3], repeatedHeaderRowRange: [0, 1] };
    const pin = { ...company, documentId, receiptNumber, representationFingerprint, provider: 'opendart-fss' as const,
      chunkId: 'mock-' + chunkRowId, contentHash: sha(chunkRowId), parserVersion: 'mock-parser',
      chunkerVersion: 'mock-chunker', schemaVersion: 'mock-chunk-' + n, sectionPath: [secret, 'table'], locator };
    return { chunkRowId, ordinal, pin };
  });
  const generations = profiles.map(({ profileId }, j) => ({ profileId, documentId, generationId: String(10 * n + j),
    generationFingerprint: sha('generation-' + n + j), representationFingerprint,
    inputManifestFingerprint: sha('input-' + n + j), expectedVectorCount: chunks.length }));
  return { company, documentId, receiptNumber, representationFingerprint, chunkSchemaVersion: 'mock-chunk-' + n, chunks, generations };
}
const documents = [document(0, 0), document(0, 1), document(1, 0), document(1, 1)];
const inventory = { schema: 'synthetic-pin-inventory@1', ...release, documents };
type Chunk = typeof documents[number]['chunks'][number];
function scalar({ pin, ordinal }: Chunk) {
  return { ...pin, locator: { entryName: 'mock.xml', firstBlockOrdinal: ordinal, lastBlockOrdinal: ordinal,
    tableId: 'mock-table', rowStart: ordinal + 2, rowEnd: ordinal + 3, repeatedHeaderRowStart: 0, repeatedHeaderRowEnd: 1 } };
}
function dataset(split: DenseEvalSplit) {
  const dev = split === 'dev', targetCount = dev ? 40 : 20;
  const entries: DenseEvalEntry[] = Array.from({ length: targetCount }, (_, i) => {
    const doc = documents[(i % 2) * 2 + 1]!;
    return { queryId: (dev ? 'DEV-' : 'HOLD-') + String(i + 1).padStart(3, '0'), split,
      queryText: secret + split + i, categories: DENSE_EVAL_CATEGORIES, company: doc.company,
      reportFamily: 'annual', evidenceModality: 'table', currentEffectiveCorrection: false,
      evidenceGroups: [{ evidenceGroupId: 'G1', grade: 2, acceptableChunks: [scalar(doc.chunks[9]!)] }],
      review: { status: dev ? 'reviewed' : 'sealed', reviewRoundCount: dev ? 1 : 2, reviewedAt: now, reviewerRoleId: 'synthetic' } };
  });
  const payload: DenseEvalDatasetPayload = { datasetId: 'dense-eval-v1', schemaVersion: 'dense-eval-dataset@1',
    split, targetCount, entries };
  return { payload, canonicalHash: canonicalSha256(payload) };
}
const dev = dataset('dev'), holdout = dataset('holdout');
const fileBytes = (data: DenseEvalDatasetEnvelope) => Buffer.from(JSON.stringify(data) + '\n');

async function setup(t: TestContext) {
  const temp = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'alpha-twin-i2bs-'));
  t.after(async () => {
    await fs.rm(temp, { recursive: true, force: true });
    await assert.rejects(fs.lstat(temp), { code: 'ENOENT' });
  });
  const repositoryRoot = join(temp, 'repo'), privateRoot = join(temp, 'synthetic-only');
  const file = (split: DenseEvalSplit) => join(privateRoot, releaseId, split, 'dataset.json');
  await fs.mkdir(join(repositoryRoot, '.git'), { recursive: true });
  for (const data of [dev, holdout]) {
    const path = file(data.payload.split);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, fileBytes(data));
  }
  return { repositoryRoot, privateRoot, file };
}
type Roots = Awaited<ReturnType<typeof setup>>;

// One grade-2 group. The expected ranks and every metric are fixed without invoking the runner or metrics.
function scenario(miss = false) {
  const runId = 'run-' + ++serial;
  const rows = holdout.payload.entries.map((entry, i) => {
    const { queryId, company } = entry, docs = documents.filter(d => d.company.symbol === company.symbol);
    const ordered = docs.map(({ documentId, representationFingerprint, receiptNumber, chunkSchemaVersion }) =>
      ({ documentId, representationFingerprint, receiptNumber, chunkSchemaVersion }));
    return { queryId, company, memberId: 'member-' + i, entryDigest: canonicalSha256(entry),
      scopeFingerprint: canonicalSha256({ schema: 'synthetic-company-scope@1', company, documents: ordered }),
      documents: ordered, generationsByProfile: profiles.map((_, j) => docs.map(d => d.generations[j]!)) };
  });
  const plan = { schema: 'synthetic-execution-plan@1', ...release, family, runId, configSha256, codeRevision,
    devCanonicalHash: dev.canonicalHash, holdoutCanonicalHash: holdout.canonicalHash,
    inventorySha256: sha(encode(inventory)), profiles: config.profiles, topK: 20, rows };
  const projected = rows.map(({ queryId, memberId, scopeFingerprint, documents }) => ({ queryId, memberId, scopeFingerprint,
    documents: documents.map(({ documentId, representationFingerprint }) => ({ documentId, representationFingerprint })) }));
  const pairs = rows.flatMap((row, i) => profiles.map(({ profileId, profileFingerprint }, j) => {
    const { queryId, company, scopeFingerprint, entryDigest } = row;
    const docs = documents.filter(d => d.company.symbol === company.symbol);
    const generations = row.generationsByProfile[j]!;
    const order = docs.flatMap(d => d.chunks);
    const answerRank = miss ? 21 : 10 + j;
    order.splice(answerRank - 1, 0, order.pop()!);
    const top = order.slice(0, 20);
    const candidates = top.map(({ ordinal, chunkRowId, pin }, k) => {
      const { schemaVersion, representationFingerprint, ...observed } = pin;
      const { generationId, generationFingerprint } = generations.find(g => g.documentId === pin.documentId)!;
      return { ...observed, ordinal, chunkRowId, generationId, generationFingerprint, denseProfileId: profileId,
        denseRank: k + 1, denseSimilarity: (20 - k) / 20 };
    });
    const response = { queryId, company, entryDigest, profile: config.profiles[j]!, scopeFingerprint, documents: row.documents,
      generations, topK: 20, status: 'matched', candidates };
    const hit = answerRank === 10 ? 1 : 0;
    const metrics = { hitAt5: 0, hitAt10: hit, recallAt5: 0, recallAt10: hit, reciprocalRankAt10: hit / 10,
      ndcgAt10: hit ? (3 / Math.log2(11)) / 3 : 0, chunkRecallAt5: 0, chunkRecallAt10: hit,
      firstRelevantRank: answerRank > 20 ? null : answerRank, hitEvidenceGroupIds: hit ? ['G1'] : [],
      missingEvidenceGroupIds: hit ? [] : ['G1'] };
    const run = { queryId, company, split: 'holdout', categories: DENSE_EVAL_CATEGORIES, profileId, profileFingerprint,
      scopeFingerprint, documents: projected[i]!.documents, topK: 20, status: 'valid', metrics };
    const trace = { queryId, profileId, candidates: top.map((c, k) => ({ rank: k + 1, modality: 'dense', chunk: scalar(c) })) };
    return { run, trace, response };
  }));
  const reproducibility = { gitSha: codeRevision, datasetVersion: versionId, devDatasetHash: dev.canonicalHash,
    holdoutDatasetHash: holdout.canonicalHash, benchmarkConfigVersion: config.schema, benchmarkConfigHash: configSha256,
    profiles, postgresqlVersion: 'NOT_RUN', pgvectorVersion: 'NOT_RUN', pricingSnapshotId: 'NOT_RUN',
    host: { os: 'synthetic', architecture: 'synthetic', cpuModel: 'synthetic', cpuCount: 1, memoryBytes: '1' },
    startedAt: now, completedAt: now };
  const artifact = { schemaVersion: 'dense-eval-result@1', reproducibility, runs: pairs.map(p => p.run),
    failures: [], decision: 'INCONCLUSIVE' };
  const ranks = { schema: 'synthetic-ranks@1', runId, releaseId, versionId, generation, rows: pairs.map(p => p.trace) };
  const i3 = { ...release, state: 'MEASURED', family, runId, configSha256, codeRevision, rows: projected,
    fingerprints: profiles.map(p => p.profileFingerprint), datasetSha256: sha(encode(holdout)),
    artifactSha256: canonicalSha256({ payload: artifact, canonicalHash: canonicalSha256(artifact) }),
    ranksSha256: canonicalSha256(ranks), reproducibilitySha256: canonicalSha256(reproducibility) };
  const fixture = { schema: 'synthetic-search-responses@1', ...release, runId, planSha256: sha(encode(plan)),
    rows: pairs.map(p => p.response) };
  return detach({ inventory, plan, fixture, i3, artifact, ranks });
}
type Model = ReturnType<typeof scenario>;

const approval = (runId: string) => ({ finalApprovalId: 'approval-' + runId, runId, releaseId, sealedVersionId: versionId,
  releaseGeneration: generation, sealApprovalId: 'mock-seal', sealManifestSha256: sha('synthetic-seal'),
  devFileSha256: sha(fileBytes(dev)), devCanonicalHash: dev.canonicalHash,
  holdoutFileSha256: sha(fileBytes(holdout)), holdoutCanonicalHash: holdout.canonicalHash,
  codeRevision, evaluationConfigSha256: configSha256, notBefore: now, expiresAt });
function offlinePermit(roots: Roots, runId: string, finalApprovalId = 'approval-' + runId) {
  const binding = { ...approval(runId), finalApprovalId };
  const input = signed(encode({ ...binding, schema: 'private-holdout-final-evaluation@1', purpose: 'final-evaluation',
    executionMode: 'synthetic-offline@1', maxExecutions: 1 }), offlineKey);
  const trust = { ...binding, now, manifestSha256: sha(input.manifest), privateRoot: roots.privateRoot,
    repositoryRoot: roots.repositoryRoot, finalPublicKeySpkiDer: der(offlineKey), sealPublicKeySha256: sha(der(sealKey)) };
  return [input, trust] as const;
}

// Re-sign even damaged fixtures: inner cross-checks must not rely on just the outer digests.
function permit(roots: Roots, m: Model, override: Partial<ReturnType<typeof approval>> = {}) {
  const inventoryBytes = encode(m.inventory), i3PlanBytes = encode(m.i3);
  const inventorySha256 = sha(inventoryBytes), planBytes = encode({ ...m.plan, inventorySha256 });
  const planSha256 = sha(planBytes), fixture = encode({ ...m.fixture, planSha256 });
  const binding = { ...approval(m.plan.runId), ...override, planSha256, inventorySha256,
    fixtureSha256: sha(fixture), i3PlanSha256: sha(i3PlanBytes) };
  const manifest = { ...binding, schema: 'private-holdout-runner-authorization@1', purpose: 'synthetic-rank-replay@1',
    executionMode: mode, maxExecutions: 1 };
  const input = signed(encode(manifest));
  const expectation = { binding, manifestSha256: sha(input.manifest), currentGeneration: generation, revoked: false, now,
    replayKeySha256: sha(der(replayKey)), sealKeySha256: sha(der(sealKey)), exportKeySha256: sha(der(exportKey)) };
  const trust = { repositoryRoot: roots.repositoryRoot, privateRoot: roots.privateRoot,
    replayPublicKeySpkiDer: der(replayKey), expectations: encode(expectation), inventoryBytes, planBytes, i3PlanBytes };
  return { input, trust, fixture, manifest, expectation };
}
type Permit = ReturnType<typeof permit>;
const execute = (p: Permit) => replay(p.input, p.trust, p.fixture);
const denied = 'PRIVATE_HOLDOUT_SYNTHETIC_REPLAY_DENIED';
async function deny(promise: Promise<unknown>, code = denied) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DenseEvaluationError);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.stack, 'DenseEvaluationError: ' + code);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(secret));
    return true;
  });
}

function monitor(t: TestContext) {
  const opens = t.mock.method(fs, 'open');
  syncBuiltinESMExports();
  t.after(() => { opens.mock.restore(); syncBuiltinESMExports(); });
  const block = () => { throw new Error('unexpected transport'); };
  const fetch = t.mock.method(globalThis, 'fetch', block), connection = t.mock.method(Socket.prototype, 'connect', block);
  const logs = (['log', 'debug', 'warn', 'info', 'error'] as const).map(k => t.mock.method(console, k, block));
  t.after(() => {
    for (const channel of [fetch, connection, ...logs]) assert.equal(channel.mock.callCount(), 0);
  });
  return opens.mock;
}

// Observe the original objects in this test process, without adding callbacks to Access.
test('one open per split, same deep-frozen snapshot, exactly 40 Holdout rows, no live call or detailed output', async t => {
  const roots = await setup(t), m = scenario(), p = permit(roots, m);
  assert.notEqual(sha(fileBytes(holdout)), m.i3.datasetSha256);
  const opens = monitor(t), freeze = Object.freeze;
  const readers = new Set<string>(), hits = new Map<string, number>();
  let replacements = 0;
  t.mock.method(Object, 'freeze', (value: { payload?: DenseEvalDatasetPayload; queryId?: string }) => {
    const payload = value?.payload;
    if (payload?.split === 'holdout') {
      const entry = payload.entries[0]!, pin = entry.evidenceGroups[0]!.acceptableChunks[0]!;
      for (const o of [payload, payload.entries, entry, entry.review, pin, pin.sectionPath, pin.locator]) assert.ok(Object.isFrozen(o));
      assert.throws(() => Object.assign(pin, { chunkId: 'changed' }), TypeError);
      Object.defineProperty(value, 'payload', { enumerable: true, get() {
        const stack = new Error().stack!;
        for (const caller of ['runBenchmarkPreflight', 'replaySyntheticResponses']) if (stack.includes(caller)) readers.add(caller);
        return payload;
      } });
      for (const split of ['dev', 'holdout'] as const) writeFileSync(roots.file(split), secret);
      replacements++;
    }
    const queryId = value?.queryId;
    if (queryId) Object.defineProperty(value, 'queryId', { enumerable: true, get() {
      if (new Error().stack!.includes('replayRow')) hits.set(queryId, (hits.get(queryId) ?? 0) + 1);
      return queryId;
    } });
    return freeze(value);
  });
  const pending = execute(p);
  for (const v of [...Object.values(p.input), ...Object.values(p.trust), p.fixture]) if (Buffer.isBuffer(v)) v.fill(0);
  p.trust.privateRoot = p.trust.repositoryRoot = secret;
  const result = await pending;
  assert.equal(result.status, 'SYNTHETIC_VALIDATED');
  assert.equal(result.benchmarkStatus, 'NOT_RUN');
  assert.deepEqual(Object.keys(result).sort(), ['benchmarkStatus', 'candidate', 'status']);
  assert.deepEqual(Reflect.ownKeys(result.candidate), []);
  assert.throws(() => JSON.stringify(result), { code: 'PRIVATE_AGGREGATE_EXPORT_DENIED' });
  assert.deepEqual(opens.calls.map(c => c.arguments[0]), [roots.file('dev'), roots.file('holdout')]);
  assert.equal(replacements, 1);
  assert.deepEqual(readers, new Set(['runBenchmarkPreflight', 'replaySyntheticResponses']));
  assert.deepEqual([...hits], holdout.payload.entries.map(e => [e.queryId, 2]));
  await deny(execute(permit(roots, m))); // even a discarded result cannot be reacquired
  assert.equal(opens.callCount(), 2);
});

test('invalid execution authority, canonical format, live substitution and missing bindings never open a split', async t => {
  const roots = await setup(t), m = scenario(), p = permit(roots, m), opens = monitor(t);
  const { input, trust, fixture, expectation } = p;
  for (const delta of [{ purpose: 'private-exact-run@1' }, { executionMode: 'live' }, { maxExecutions: 2 },
    { runId: undefined }, { extra: secret }, { releaseGeneration: 2 }, { sealApprovalId: 'other' },
    { codeRevision: 'a'.repeat(40) }, { evaluationConfigSha256: sha('other') }, { devCanonicalHash: sha('other') },
    { holdoutFileSha256: sha('other') }, { finalApprovalId: 'other' }]) {
    const altered = signed(encode({ ...p.manifest, ...delta }));
    await deny(replay(altered, { ...trust, expectations: encode({ ...expectation, manifestSha256: sha(altered.manifest) }) }, fixture));
  }
  for (const raw of [Buffer.concat([input.manifest, Buffer.from('\n')]), Buffer.from([255]), Buffer.alloc(4097)]) {
    await deny(replay(signed(raw), { ...trust, expectations: encode({ ...expectation, manifestSha256: sha(raw) }) }, fixture));
  }
  for (const delta of [{ revoked: true }, { currentGeneration: 4 }, { now: expiresAt }, { now: '1999-12-31T23:59:59Z' },
    { now: '2000-02-30T00:00:00Z' }, { exportKeySha256: expectation.replayKeySha256 }, { binding: false }]) {
    await deny(replay(input, { ...trust, expectations: encode({ ...expectation, ...delta }) }, fixture));
  }
  for (const key of ['planBytes', 'inventoryBytes', 'i3PlanBytes'] as const) {
    await deny(replay(input, { ...trust, [key]: encode({}) }, fixture));
  }
  await deny(replay(input, trust, encode({})));
  await deny(replay(input, trust, new Uint8Array(new SharedArrayBuffer(8))));
  await deny(replay(input, trust, Buffer.alloc(8 * 1024 * 1024 + 1)));
  await deny(replay(signed(input.manifest, sealKey), trust, fixture));
  await deny(replay(true as unknown as typeof input, trust, fixture));
  await deny(replay(offlinePermit(roots, 'not-replay')[0], trust, fixture));
  await deny(replay(input, Object.defineProperty({ ...trust }, 'planBytes', { get: () => { throw new Error(secret); } }), fixture));
  m.fixture.mode = 'live';
  await deny(execute(permit(roots, m)));
  assert.equal(opens.callCount(), 0);
  await execute(p); // failures before reservation did not spend either ID
});

test('a signed plan is not an Access handoff; even consistently re-signed configuration drift is denied before I/O', async t => {
  const roots = await setup(t), m = scenario(), p = permit(roots, m);
  const opens = monitor(t);
  const auth = verifyReplayAuthorization(p.input, p.trust, p.fixture);
  const snapshot = Object.freeze({ dev: Object.freeze(detach(dev)), holdout: Object.freeze(detach(holdout)) });
  assert.throws(() => replaySyntheticResponses({ auth, snapshot }), { code: denied });
  m.plan.configSha256 = m.i3.configSha256 = sha('other-config');
  await deny(execute(permit(roots, m, { evaluationConfigSha256: m.plan.configSha256 })));
  const changed = scenario();
  changed.plan.profiles[0]!.dimensions = 768;
  await deny(execute(permit(roots, changed)));
  assert.equal(opens.callCount(), 0);
});

test('same-tick collisions, offline to replay and replay to offline reject either reused ID', async t => {
  const roots = await setup(t), first = scenario(), second = scenario();
  const p = permit(roots, first), losing = permit(roots, second, { finalApprovalId: p.manifest.finalApprovalId });
  const opens = monitor(t);
  const result = await Promise.allSettled([execute(p), execute(p), execute(losing)]);
  assert.deepEqual(result.map(r => r.status), ['fulfilled', 'rejected', 'rejected']);
  await deny(execute(permit(roots, first, { finalApprovalId: 'other' })));
  const offlineDenied = 'PRIVATE_HOLDOUT_FINAL_EVALUATION_DENIED';
  await deny(offline(...offlinePermit(roots, first.plan.runId, 'different')), offlineDenied);
  await deny(offline(...offlinePermit(roots, 'different', p.manifest.finalApprovalId)), offlineDenied);
  assert.equal(opens.callCount(), 2);
  const legacy = await offline(...offlinePermit(roots, second.plan.runId));
  assert.equal(legacy.benchmarkStatus, 'NOT_RUN');
  await deny(execute(permit(roots, second, { finalApprovalId: 'another' })));
  await deny(execute(permit(roots, scenario(), { finalApprovalId: legacy.finalApprovalId })));
  assert.equal(opens.callCount(), 4);
});

test('file denial consumes reservations, never reopens after repair or falls back to another root', async t => {
  const roots = await setup(t), p = permit(roots, scenario());
  await fs.rm(roots.file('holdout'));
  const opens = monitor(t);
  await deny(execute(p));
  await fs.writeFile(roots.file('holdout'), fileBytes(holdout));
  await deny(execute(p));
  assert.equal(opens.callCount(), 1);
  await deny(replay(p.input, { ...p.trust, privateRoot: roots.repositoryRoot }, p.fixture));
  const bad = permit(roots, scenario());
  await deny(replay(bad.input, { ...bad.trust, privateRoot: roots.repositoryRoot }, bad.fixture));
  assert.equal(opens.callCount(), 1);
  const wrong = permit(roots, scenario(), { holdoutFileSha256: sha('wrong') });
  await deny(execute(wrong));
  assert.equal(opens.callCount(), 3);
});

test('each path reserves 256 independently, with no eviction or rollback after interruption', async t => {
  const api: typeof import('../evaluation/filingDense/privateHoldoutAccess.js') =
    await import(new URL('../evaluation/filingDense/privateHoldoutAccess.ts?quota', import.meta.url).href);
  const roots = await setup(t), m = scenario();
  const interrupted = t.mock.method(fs, 'realpath', () => { throw new Error(secret); });
  syncBuiltinESMExports();
  t.after(() => { interrupted.mock.restore(); syncBuiltinESMExports(); });
  // Stop at the first I/O, before plan/response consumption. Vary only the signed run bindings.
  for (let n = 0; n <= 256; n++) {
    m.plan.runId = m.fixture.runId = m.i3.runId = 'quota-' + n;
    const { input, trust, fixture } = permit(roots, m);
    await deny(api.rehearseSyntheticRunner(input, trust, fixture));
    assert.equal(interrupted.mock.callCount(), Math.min(256, n + 1));
  }
  for (let n = 0; n <= 256; n++) {
    await deny(api.consumeSyntheticFinalEvaluation(...offlinePermit(roots, 'old-' + n)), 'PRIVATE_HOLDOUT_FINAL_EVALUATION_DENIED');
    assert.equal(interrupted.mock.callCount(), 256 + Math.min(256, n + 1));
  }
});

async function rejectVariants(t: TestContext, mutations: ((m: Model) => void)[], miss = false) {
  const roots = await setup(t);
  monitor(t);
  for (const mutate of mutations) {
    const m = scenario(miss);
    mutate(m);
    await deny(execute(permit(roots, m)));
  }
}

test('response count, failed or unstarted results, missing and duplicate run keys never become misses', t =>
  rejectVariants(t, [
    m => m.fixture.rows.pop(),
    m => m.fixture.rows.push(m.fixture.rows[0]!),
    m => m.fixture.rows[3] = m.fixture.rows[2]!,
    m => m.fixture.rows[1]!.queryId = 'DEV-001',
    m => m.fixture.rows[39]!.status = 'provider_failure',
    m => m.fixture.rows[0]!.status = 'NOT_RUN',
    m => m.i3.state = 'NOT_RUN',
    m => m.fixture.rows[0]!.candidates = [],
    m => m.fixture.rows[1]!.candidates.pop(),
  ]));

test('rejects injected metrics, topK 8, wrong or repeated ranks, disorder and invalid similarity', t =>
  rejectVariants(t, [
    m => m.plan.topK = 8,
    m => m.fixture.rows[0]!.topK = 8,
    m => m.fixture.rows[0]!.candidates[1]!.denseRank = 1,
    m => m.fixture.rows[0]!.candidates[1]!.denseSimilarity = 1.5,
    m => m.fixture.rows[0]!.candidates[5]!.denseSimilarity = 0.99,
    m => m.fixture.rows[0]!.candidates[10]!.denseSimilarity = m.fixture.rows[0]!.candidates[9]!.denseSimilarity,
    m => m.fixture.rows[0]!.candidates[0] = { ...m.fixture.rows[0]!.candidates[1]!, denseRank: 1 },
    m => Object.assign(m.fixture.rows[0]!, { metrics: { hitAt10: 1 } }),
    m => {
      m.artifact.runs[1]!.metrics.hitAt10 = 1;
      m.i3.artifactSha256 = canonicalSha256({ payload: m.artifact, canonicalHash: canonicalSha256(m.artifact) });
    },
  ]));

test('both profiles must independently match the planned scope, ordered documents, models and generations', t =>
  rejectVariants(t, [
    m => m.fixture.rows[0]!.company.symbol = '000002',
    m => m.fixture.rows[1]!.entryDigest = sha(secret),
    m => m.fixture.rows.slice(0, 2).forEach(r => r.scopeFingerprint = sha(secret)),
    m => m.fixture.rows.slice(0, 2).forEach(r => r.documents.reverse()),
    m => m.fixture.rows.slice(0, 2).forEach(r => r.documents[1]!.representationFingerprint = sha(secret)),
    m => m.fixture.rows.slice(0, 2).forEach(r => r.profile.profileFingerprint = sha(secret)),
    m => m.fixture.rows[0]!.profile.dimensions = 768,
    m => m.fixture.rows[0]!.profile.responseModel = 'other',
    m => m.fixture.rows[1]!.profile.requestedModel = 'other',
    m => m.fixture.rows[1]!.generations = m.fixture.rows[0]!.generations,
    m => m.fixture.rows.slice(0, 2).forEach(r => r.generations[0]!.generationId = '99'),
    m => m.fixture.rows[1]!.generations[0]!.expectedVectorCount++,
    m => m.inventory.documents[0]!.generations[0]!.representationFingerprint = sha(secret),
    m => m.plan.rows[0]!.generationsByProfile[1]![1]!.inputManifestFingerprint = sha(secret),
    m => m.plan.rows[0]!.documents.reverse(),
    m => m.plan.rows[0]!.entryDigest = sha(secret),
  ]));

test('full inventory checks for non-answer rows, schema provenance and lossless table locators', t =>
  rejectVariants(t, [
    m => m.fixture.rows[0]!.candidates[0]!.receiptNumber = '00000000000009',
    m => m.fixture.rows[1]!.candidates[0]!.generationId = '23',
    m => m.fixture.rows[0]!.candidates[0]!.chunkRowId = '101',
    m => m.fixture.rows[0]!.candidates[0]!.chunkId = 'other',
    m => m.fixture.rows[0]!.candidates[0]!.sectionPath = ['other'],
    m => m.fixture.rows[1]!.candidates[0]!.locator.rowRange[1] = 9,
    m => Reflect.deleteProperty(m.fixture.rows[0]!.candidates[0]!.locator, 'repeatedHeaderRowRange'),
    m => Object.assign(m.fixture.rows[0]!.candidates[0]!, { schemaVersion: 'invented' }),
    m => m.inventory.documents[0]!.chunks[0]!.pin.schemaVersion = 'wrong',
    m => Reflect.deleteProperty(m.inventory.documents[0]!.chunks[0]!.pin, 'schemaVersion'),
    m => m.inventory.documents[0]!.chunks[0]!.pin.locator.repeatedHeaderRowRange = [2, 1],
    m => m.inventory.documents[0]!.chunks[0]!.pin.contentHash = sha(secret),
  ]));

test('the entire accepted corpus must contain the exact annotation even outside both top twenties', t =>
  rejectVariants(t, [
    m => m.inventory.documents[1]!.chunks[9]!.pin.sectionPath = ['other'],
    m => m.inventory.documents[1]!.chunks[9]!.pin.locator.rowRange[1] = 14,
    m => m.inventory.documents[1]!.chunks[9]!.pin.chunkId = 'outside',
    m => m.plan.rows[0]!.documents.pop(),
  ], true));

test('independent I3 plan binds original Dev, canonical wire bytes, ranks, reproducibility, generation and code', t =>
  rejectVariants(t, [
    m => m.i3.datasetSha256 = sha(fileBytes(holdout)),
    m => m.i3.reproducibilitySha256 = sha(secret),
    m => m.i3.generation++,
    m => m.i3.codeRevision = 'd'.repeat(40),
    m => m.i3.configSha256 = sha(secret),
    m => m.i3.rows[0]!.documents.reverse(),
    m => m.i3.fingerprints.reverse(),
    m => {
      m.ranks.rows[0]!.candidates[0]!.chunk.locator.repeatedHeaderRowEnd = 0;
      m.i3.ranksSha256 = canonicalSha256(m.ranks);
    },
    m => {
      m.artifact.reproducibility.devDatasetHash = sha(secret);
      m.i3.reproducibilitySha256 = canonicalSha256(m.artifact.reproducibility);
      m.i3.artifactSha256 = canonicalSha256({ payload: m.artifact, canonicalHash: canonicalSha256(m.artifact) });
    },
  ]));

test('no real-shaped payloads, arbitrary fields, callbacks, query text or detailed artifacts in the response', t =>
  rejectVariants(t, [
    m => Object.assign(m.fixture, { source: 'live' }),
    m => Object.assign(m.fixture.rows[0]!, { queryText: secret }),
    m => Object.assign(m.fixture.rows[0]!.candidates[0]!, { sourceText: secret, retrievalText: secret }),
    m => Object.assign(m.fixture.rows[0]!, { artifact: m.artifact, csv: secret }),
    m => Object.assign(m.plan, { live: true, database: secret, consumer: secret }),
    m => Object.assign(m.i3, { detail: secret }),
  ]));

test('offline-only preflight rejects forged targets and unready gates; dataset errors cannot masquerade as offline', async t => {
  const roots = await setup(t), m = scenario();
  const opens = monitor(t);
  const frozen = (value: unknown): void => {
    if (typeof value === 'object' && value !== null) { Object.values(value).forEach(frozen); Object.freeze(value); }
  };
  const data = detach({ dev, holdout });
  frozen(data);
  const forged = { environment: 'benchmark', verified: true } as unknown as Parameters<typeof runBenchmarkPreflight>[0]['database'];
  const preflight = runBenchmarkPreflight({ ...data, registeredProfiles: profiles.slice(0, 1),
    requiredProfileIds: [profiles[0]!.profileId, profiles[1]!.profileId], database: forged,
    liveBudget: DEFAULT_LIVE_CALL_BUDGET, pricingSnapshotProvided: true, benchmarkConfigValid: true,
    hostMetadataAvailable: true, largeCalibrationStatus: 'not_verified', bothProfilesFullScopeReady: false,
    performanceFixtureCandidateRows: 39_999 });
  assert.equal(preflight.ready, false);
  assert.deepEqual(preflight.reasons, ['PROFILE_NOT_REGISTERED:' + profiles[1]!.profileId, 'PRODUCTION_DATABASE_GUARD',
    'LIVE_BUDGET_NOT_APPROVED', 'LARGE_CALIBRATION_NOT_VERIFIED', 'PROFILE_SCOPE_NOT_READY', 'PERFORMANCE_FIXTURE_BELOW_40K']);
  const incomplete = detach(dev);
  incomplete.payload.entries.pop();
  incomplete.canonicalHash = canonicalSha256(incomplete.payload);
  await fs.writeFile(roots.file('dev'), fileBytes(incomplete));
  m.plan.devCanonicalHash = incomplete.canonicalHash;
  await deny(execute(permit(roots, m, { devCanonicalHash: incomplete.canonicalHash, devFileSha256: sha(fileBytes(incomplete)) })));
  assert.equal(opens.callCount(), 2);
});

function exportPermit(m: Model, miss: boolean, checkpoint?: { head: string; sequence: number }) {
  const { runId, datasetSha256, artifactSha256, ranksSha256 } = m.i3;
  const members = m.i3.rows.map(({ queryId, memberId }) => ({ queryId, memberId }));
  const bootstrap = encode({ domain: 'i3-synthetic-history@1', complete: true, records: [],
    releases: [{ releaseId, versionId, family, members }], exportKeySha256: sha(der(exportKey)),
    sealKeySha256: sha(der(sealKey)), executionKeySha256: sha(der(replayKey)) });
  const bootstrapSha256 = sha(bootstrap);
  const historyHeadSha256 = checkpoint?.head ?? canonicalSha256({ domain: 'i3-history-seed@1', bootstrapSha256 });
  const historySequence = checkpoint?.sequence ?? 0;
  const ids = members.map(m => m.memberId).sort();
  const memberSetDigest = canonicalSha256({ domain: 'i3-members@1', members: ids });
  const bindingSha256 = canonicalSha256({ domain: 'i3-binding@1', family, memberSetDigest, runId, releaseId, versionId,
    generation, holdoutHash: holdout.canonicalHash, datasetSha256, artifactSha256, ranksSha256,
    planSha256: sha(encode(m.i3)), codeRevision, configSha256 });
  const schemaVersion = 'dense-synthetic-holdout-aggregate@1', policyVersion = 'whole20-hit10-once@1';
  const output = encode({ schemaVersion, policyVersion, mode, split: 'holdout', questionCount: 20,
    profiles: [{ profile: 'small', hitAt10Pct: miss ? 0 : 100 }, { profile: 'large', hitAt10Pct: 0 }] });
  const candidateSha256 = sha(output), audience = 'synthetic-memory@1', exportApprovalId = 'export-' + runId;
  const binding = { schemaVersion, policyVersion, purpose: 'aggregate-export', audience, exportApprovalId,
    candidateSha256, bindingSha256, historyHeadSha256, historySequence, notBefore: now, expiresAt };
  const input = signed(encode({ ...binding, schema: 'private-holdout-aggregate-export-approval@1', maxExports: 1 }), exportKey);
  const trust = { bootstrap, exportPublicKeySpkiDer: der(exportKey),
    expectations: encode({ ...binding, manifestSha256: sha(input.manifest), bootstrapSha256, now }) };
  const reservation = { family, members: ids, exportApprovalId, candidateSha256, bindingSha256, policyVersion, audience,
    status: 'RESERVED' };
  const next = { head: canonicalSha256({ domain: 'i3-history-reservation@1', previous: historyHeadSha256,
    sequence: historySequence + 1, reservation }), sequence: historySequence + 1 };
  return { input, trust, output, next };
}

test('full misses are measured zeros, not NOT_RUN; only independent I3 approval can return bytes in memory once', async t => {
  const roots = await setup(t), m = scenario(true), again = scenario();
  monitor(t);
  const notRun = prepare({ state: 'NOT_RUN' }, encode({ state: 'NOT_RUN', mode, releaseId, runId: 'unused' }));
  assert.deepEqual(notRun, { status: 'PRIVATE_NOT_RUN' });
  const p = permit(roots, m), result = await execute(p), nextRun = await execute(permit(roots, again));
  assert.equal(result.benchmarkStatus, 'NOT_RUN');
  assert.ok(m.fixture.rows.every(r => r.candidates.length === 20));
  const first = exportPermit(m, true), other = exportPermit(again, false);
  const rejected = { code: 'PRIVATE_AGGREGATE_EXPORT_DENIED' };
  assert.throws(() => emit(result.candidate, p.input, first.trust), rejected);
  assert.throws(() => emit(result.candidate, signed(first.input.manifest), first.trust), rejected);
  assert.throws(() => emit(result.candidate, other.input, other.trust), rejected);
  const bytes = Buffer.from(emit(result.candidate, first.input, first.trust));
  assert.deepEqual(bytes, first.output);
  assert.ok(!bytes.includes(secret) && !bytes.includes('HOLD-'));
  assert.throws(() => emit(result.candidate, first.input, first.trust), rejected);
  const duplicate = exportPermit(again, false, first.next);
  assert.throws(() => emit(nextRun.candidate, duplicate.input, duplicate.trust), rejected);
});

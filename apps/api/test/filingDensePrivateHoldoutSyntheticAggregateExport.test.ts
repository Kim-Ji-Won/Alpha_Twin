import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';

import { canonicalJson, canonicalSha256 } from '../evaluation/filingDense/canonical.js';
import { DENSE_EVAL_SMALL_PROFILE_ID, DENSE_EVAL_LARGE_PROFILE_ID, DenseEvaluationError,
  type DenseEvalChunkPin, type DenseEvalEntry, type DenseEvalRunRecord } from '../evaluation/filingDense/contracts.js';
import { evaluateRankedCandidates } from '../evaluation/filingDense/metrics.js';
import type * as Boundary from '../evaluation/filingDense/privateHoldoutSyntheticAggregateExport.js';

type API = typeof Boundary;
type Ref = Parameters<API['emitReviewedSyntheticAggregate']>[0];
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
const schemaVersion = 'dense-synthetic-holdout-aggregate@1', policyVersion = 'whole20-hit10-once@1';
const purpose = 'aggregate-export', audience = 'synthetic-memory@1', mode = 'synthetic-only';
const secret = 'SYNTHETIC_I3_PRIVATE_SENTINEL', utc = '2000-01-01T00:00:00Z', end = '2000-01-02T00:00:00Z';
const buf = (o: unknown) => Buffer.from(canonicalJson(o));
const sha = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex');
const profiles = [DENSE_EVAL_SMALL_PROFILE_ID, DENSE_EVAL_LARGE_PROFILE_ID];
const fingerprints = profiles.map(p => sha('synthetic-' + p));
const exportKey = generateKeyPairSync('ed25519'), sealKey = generateKeyPairSync('ed25519'), execKey = generateKeyPairSync('ed25519');
const der = (k: typeof exportKey) => k.publicKey.export({ type: 'spki', format: 'der' });
let instance = 0;
// Only the harness creates isolated ESM instances. There is no product reset or history constructor.
async function fresh(): Promise<API> {
  return import(new URL('../evaluation/filingDense/privateHoldoutSyntheticAggregateExport.ts?case=' + ++instance, import.meta.url).href);
}
function deny(fn: () => unknown) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof DenseEvaluationError);
    assert.equal(e.code, 'PRIVATE_AGGREGATE_EXPORT_DENIED');
    assert.equal(e.message, e.code); assert.equal(e.stack, e.name + ': ' + e.code);
    assert.equal(e.cause, undefined); assert.ok(!JSON.stringify(e).includes(secret)); return true;
  });
}
function fixture(tag = 'a', hits = [12, 13]) {
  const releaseId = 'release-' + tag, runId = 'run-' + tag, family = 'family-' + tag, versionId = 'synthetic-v1';
  const documents = ['first', 'second'].map(d => ({ documentId: 'synthetic-' + d, representationFingerprint: sha(d) }));
  const company = { corpCode: '00000000', symbol: '000000' };
  const pin = (name: string): DenseEvalChunkPin => ({ ...company, ...documents[0]!, provider: 'opendart-fss',
    receiptNumber: '00000000000000', chunkId: name, contentHash: sha(name), parserVersion: 'synthetic',
    chunkerVersion: 'synthetic', schemaVersion: 'synthetic', sectionPath: [secret], locator: { ordinal: 3 } });
  const entries: DenseEvalEntry[] = Array.from({ length: 20 }, (_, i) => ({
    queryId: 'HOLD-' + String(i + 1).padStart(3, '0'), split: 'holdout', queryText: secret + i,
    categories: ['risk', 'causal'], company, reportFamily: 'annual', evidenceModality: 'narrative', currentEffectiveCorrection: false,
    review: { status: 'sealed', reviewRoundCount: 2, reviewedAt: utc, reviewerRoleId: 'synthetic' },
    evidenceGroups: [{ evidenceGroupId: 'G1', grade: 2, acceptableChunks: [pin('good-' + i)] }],
  }));
  const rows = entries.map((e, i) => ({ queryId: e.queryId, scopeFingerprint: sha('scope-' + i),
    memberId: 'member-' + tag + '-' + i, documents: structuredClone(documents) }));
  const dataset = { datasetId: 'dense-eval-v1', schemaVersion: 'dense-eval-dataset@1', split: 'holdout', targetCount: 20, entries };
  const codeRevision = 'a'.repeat(40), configSha256 = sha('synthetic config');
  const repro = { gitSha: codeRevision, datasetVersion: versionId, devDatasetHash: sha('synthetic dev'),
    holdoutDatasetHash: canonicalSha256(dataset), benchmarkConfigVersion: 'synthetic', benchmarkConfigHash: configSha256,
    profiles: profiles.map((profileId, i) => ({ profileId, profileFingerprint: fingerprints[i],
      requestedModel: 'synthetic', responseModel: 'synthetic' })), postgresqlVersion: 'not-run', pgvectorVersion: 'not-run',
    host: { os: 'synthetic', architecture: 'mock', cpuModel: 'mock', cpuCount: 1, memoryBytes: '1000' },
    pricingSnapshotId: 'synthetic', startedAt: utc, completedAt: utc };
  const ranks = entries.flatMap((e, i) => profiles.map((profileId, j) => {
    const chunks = i < hits[j]! ? [pin('distractor'), e.evidenceGroups[0]!.acceptableChunks[0]!]
      : i % 2 ? [] : [pin('miss')];
    return { queryId: e.queryId, profileId, candidates: chunks.map((chunk, n) => ({ rank: n + 1, chunk })) };
  }));
  const runs: DenseEvalRunRecord[] = ranks.map((r, n) => {
    const i = Math.floor(n / 2), e = entries[i]!;
    return { queryId: e.queryId, split: e.split, categories: [...e.categories], company: { ...e.company },
      profileId: r.profileId, profileFingerprint: fingerprints[n % 2]!, topK: 20, scopeFingerprint: rows[i]!.scopeFingerprint,
      documents: structuredClone(documents), status: 'valid', metrics: evaluateRankedCandidates(e, r.candidates) };
  });
  return { runId, releaseId, versionId, generation: 1, family, codeRevision, configSha256, hits, rows,
    dataset: dataset as Mutable<typeof dataset>, ranks: ranks as Mutable<typeof ranks>,
    artifact: { schemaVersion: 'dense-eval-result@1', runs: runs as Mutable<DenseEvalRunRecord>[],
      failures: [] as unknown[], reproducibility: repro, decision: 'INCONCLUSIVE' } };
}
type Model = ReturnType<typeof fixture>;
function publicBytes(small: number, large: number) {
  return buf({ schemaVersion, policyVersion, mode, split: 'holdout', questionCount: 20,
    profiles: [{ profile: 'small', hitAt10Pct: small }, { profile: 'large', hitAt10Pct: large }] });
}
function wire(m: Model) {
  const { runId, releaseId, versionId, generation, family, codeRevision, configSha256 } = m;
  const env = (payload: unknown) => buf({ payload, canonicalHash: canonicalSha256(payload) });
  const input = { dataset: env(m.dataset), artifact: env(m.artifact),
    ranks: buf({ schema: 'synthetic-ranks@1', runId, releaseId, versionId, generation, rows: m.ranks }) };
  const datasetSha256 = sha(input.dataset), artifactSha256 = sha(input.artifact), ranksSha256 = sha(input.ranks);
  const plan = { mode, state: 'MEASURED', runId, releaseId, versionId, generation, family, codeRevision, configSha256,
    datasetSha256, artifactSha256, ranksSha256, reproducibilitySha256: canonicalSha256(m.artifact.reproducibility), fingerprints, rows: m.rows };
  const planBytes = buf(plan);
  const members = m.rows.map(r => r.memberId).sort(), memberSetDigest = canonicalSha256({ domain: 'i3-members@1', members });
  const binding = canonicalSha256({ domain: 'i3-binding@1', family, memberSetDigest, runId, releaseId, versionId, generation,
    holdoutHash: canonicalSha256(m.dataset), datasetSha256, artifactSha256, ranksSha256, planSha256: sha(planBytes), codeRevision, configSha256 });
  return { input, plan, planBytes, members, family, binding, output: publicBytes(m.hits[0]! * 5, m.hits[1]! * 5) };
}
type Wire = ReturnType<typeof wire>;
function prepare(api: API, w: Wire) {
  const result = api.prepareSyntheticAggregate(w.input, w.planBytes);
  assert.equal(result.status, 'PRIVATE_CANDIDATE'); return result.ref;
}
const stable = (m: Model) => ({ releaseId: m.releaseId, versionId: m.versionId, family: m.family,
  members: m.rows.map(({ queryId, memberId }) => ({ queryId, memberId })) });
function legacy(m: Model, i: number, status = 'ISSUED') {
  return { family: m.family, members: [m.rows[0]!.memberId], exportApprovalId: 'old-' + i,
    candidateSha256: sha('legacy'), bindingSha256: sha('old-binding-' + i), policyVersion: 'previous@1', audience: 'legacy@1', status };
}
function bootstrap(models: Model[], records: ReturnType<typeof legacy>[] = []) {
  return { domain: 'i3-synthetic-history@1', complete: true, releases: models.map(stable), records,
    exportKeySha256: sha(der(exportKey)), sealKeySha256: sha(der(sealKey)), executionKeySha256: sha(der(execKey)) };
}
type Seed = ReturnType<typeof bootstrap>;
const genesis = (b: Seed) => ({ head: canonicalSha256({ domain: 'i3-history-seed@1', bootstrapSha256: sha(buf(b)) }), seq: b.records.length });
function permit(w: Wire, b: Seed, approval = 'export-a', checkpoint = genesis(b)) {
  const manifest = { schema: 'private-holdout-aggregate-export-approval@1', purpose, audience, exportApprovalId: approval,
    schemaVersion, policyVersion, candidateSha256: sha(w.output), bindingSha256: w.binding, historyHeadSha256: checkpoint.head,
    historySequence: checkpoint.seq, notBefore: utc, expiresAt: end, maxExports: 1 };
  const expectation = { purpose, audience, exportApprovalId: approval, schemaVersion, policyVersion,
    candidateSha256: sha(w.output), bindingSha256: w.binding, manifestSha256: sha(buf(manifest)), bootstrapSha256: sha(buf(b)),
    historyHeadSha256: checkpoint.head, historySequence: checkpoint.seq, notBefore: utc, expiresAt: end, now: utc };
  const signed = { manifest: buf(manifest), signature: sign(null, buf(manifest), exportKey.privateKey) };
  const trust = { expectations: buf(expectation), bootstrap: buf(b), exportPublicKeySpkiDer: der(exportKey) };
  const reservation = { family: w.family, members: w.members, exportApprovalId: approval, candidateSha256: sha(w.output),
    bindingSha256: w.binding, policyVersion, audience, status: 'RESERVED' };
  const next = { head: canonicalSha256({ domain: 'i3-history-reservation@1', previous: checkpoint.head,
    sequence: checkpoint.seq + 1, reservation }), seq: checkpoint.seq + 1 };
  return { signed, trust, manifest, expectation, next };
}
type Permit = ReturnType<typeof permit>;
const emit = (api: API, ref: Ref, p: Permit) => api.emitReviewedSyntheticAggregate(ref, p.signed, p.trust);
function authorizeBytes(api: API, ref: Ref, p: Permit, bytes: Buffer, expected = {}, key = exportKey) {
  return api.emitReviewedSyntheticAggregate(ref, { manifest: bytes, signature: sign(null, bytes, key.privateKey) },
    { ...p.trust, expectations: buf({ ...p.expectation, manifestSha256: sha(bytes), ...expected }) });
}

test('independently signed exact canonical 20x2 output, and only after approval', async () => {
  const api = await fresh(), m = fixture(), w = wire(m), b = bootstrap([m]), p = permit(w, b);
  const got = api.prepareSyntheticAggregate(w.input, w.planBytes);
  assert.equal(got.status, 'PRIVATE_CANDIDATE'); assert.deepEqual(Object.keys(got).sort(), ['ref', 'status']);
  assert.deepEqual(Reflect.ownKeys(got.ref), []); assert.equal(Object.getPrototypeOf(got.ref), null);
  assert.ok(Object.isFrozen(got.ref)); assert.throws(() => Object.assign(got.ref, { approved: true }), TypeError);
  deny(() => JSON.stringify(got)); deny(() => JSON.stringify(got.ref));
  assert.throws(() => structuredClone(got.ref), { name: 'DataCloneError' });
  const other = await fresh();
  for (const ref of [{ ...got.ref }, JSON.parse('{}'), { approved: true }, Object.create(got.ref)]) {
    deny(() => emit(api, ref as Ref, p));
  }
  deny(() => emit(other, got.ref, p)); assert.deepEqual(Object.keys(api).sort(), ['emitReviewedSyntheticAggregate', 'prepareSyntheticAggregate']);
  w.input.dataset.fill(0); w.input.artifact.fill(0); w.input.ranks.fill(0); w.planBytes.fill(0);
  const out = Buffer.from(emit(api, got.ref, p)); assert.deepEqual(out, publicBytes(60, 65));
  assert.ok(!out.includes(secret) && !out.includes('HOLD-') && !out.includes(w.binding)); deny(() => emit(api, got.ref, p));
});

test('reordered evidence has identical canonical projection but requires a different reviewed binding', async () => {
  const a = fixture(), b = bootstrap([a]), w = wire(a);
  a.artifact.runs.reverse(); a.ranks.reverse(); a.rows.reverse();
  const reordered = wire(a); assert.notEqual(w.binding, reordered.binding);
  const api = await fresh(), ref = prepare(api, reordered);
  deny(() => emit(api, ref, permit(w, b))); assert.deepEqual(Buffer.from(emit(api, ref, permit(reordered, b))), w.output);
});

test('a private non-run, incomplete measurement and valid zero are different', async () => {
  const api = await fresh(), m = fixture('zero', [0, 0]), w = wire(m), b = bootstrap([m]);
  const no = { mode, state: 'NOT_RUN', runId: m.runId, releaseId: m.releaseId };
  assert.deepEqual(api.prepareSyntheticAggregate({ state: 'NOT_RUN' }, buf(no)), { status: 'PRIVATE_NOT_RUN' });
  deny(() => api.prepareSyntheticAggregate(w.input, buf(no)));
  deny(() => api.prepareSyntheticAggregate({ state: 'NOT_RUN' }, w.planBytes));
  deny(() => api.prepareSyntheticAggregate({ state: 'NOT_RUN', benchmarkStatus: 'NOT_RUN' } as never, buf(no)));
  assert.deepEqual(Buffer.from(emit(api, prepare(api, w), permit(w, b))), publicBytes(0, 0));
  m.artifact.decision = 'NOT_RUN'; deny(() => prepare(api, wire(m)));
});

test('entire pinned population and forty unique pairs, never a partial valid denominator', async () => {
  const api = await fresh();
  const cases: ((m: Model) => void)[] = [
    m => { m.dataset.entries.pop(); }, m => { m.dataset.entries.push(m.dataset.entries[0]!); },
    m => { m.rows[1]!.queryId = m.rows[0]!.queryId; }, m => { m.rows[1]!.memberId = m.rows[0]!.memberId; },
    m => { m.rows[0]!.queryId = 'HOLD-999'; }, m => { m.dataset.targetCount = 19; },
    m => { m.dataset.entries[0]!.review.status = 'pending'; }, m => { m.artifact.runs[0]!.split = 'dev'; },
    m => { m.artifact.runs[1] = m.artifact.runs[0]!; }, m => { m.ranks[1] = m.ranks[0]!; },
    m => { m.ranks.pop(); }, m => { m.artifact.runs.pop(); }, m => { m.artifact.runs[0]!.profileId = 'other'; },
    m => { m.artifact.runs[0]!.status = 'timeout'; }, m => { delete m.artifact.runs[0]!.metrics; },
    m => { Object.assign(m.artifact.runs[0]!, { failureCode: 'fail' }); }, m => { m.artifact.failures.push({ code: 'fail' }); },
    m => { Object.assign(m.artifact, { summary: { valid: 19, meanHitAt10: 0.5 } }); },
  ];
  for (const change of cases) { const m = fixture(); change(m); deny(() => prepare(api, wire(m))); }
});

test('independent scope and document order, representation, profile identities and provenance', async () => {
  const api = await fresh();
  const cases: ((m: Model) => void)[] = [
    m => { m.artifact.runs.slice(0, 2).forEach(r => { r.scopeFingerprint = sha('wrong'); }); },
    m => { m.artifact.runs.slice(0, 2).forEach(r => r.documents.reverse()); },
    m => { m.artifact.runs.slice(0, 2).forEach(r => { r.documents[0]!.representationFingerprint = sha('wrong'); }); },
    m => { m.rows[0]!.documents.push(m.rows[0]!.documents[0]!); },
    m => { m.artifact.runs[0]!.categories = ['risk', 'risk']; }, m => { m.artifact.runs[0]!.company.symbol = '999999'; },
    m => { m.artifact.runs[0]!.topK = 10; }, m => { m.artifact.runs[0]!.profileFingerprint = fingerprints[1]!; },
    m => { m.artifact.reproducibility.holdoutDatasetHash = sha('wrong'); }, m => { m.artifact.reproducibility.datasetVersion = 'other-release'; },
    m => { m.artifact.reproducibility.gitSha = 'f'.repeat(40); }, m => { m.artifact.reproducibility.benchmarkConfigHash = sha('bad'); },
    m => { m.artifact.reproducibility.profiles.reverse(); },
  ];
  for (const change of cases) { const m = fixture(); change(m); deny(() => prepare(api, wire(m))); }
  const w = wire(fixture());
  for (const field of ['runId', 'releaseId', 'versionId', 'generation', 'reproducibilitySha256', 'datasetSha256', 'artifactSha256', 'ranksSha256']) {
    deny(() => api.prepareSyntheticAggregate(w.input, buf({ ...w.plan, [field]: field === 'generation' ? 2 : sha('different') })));
  }
});

test('recompute all metrics and validate the rank trace, not only hitAt10', async () => {
  const api = await fresh();
  const cases: ((m: Model) => void)[] = [
    m => { m.ranks[0]!.candidates = []; }, m => { m.ranks[0]!.candidates[0]!.rank = 1.5; },
    m => { const c = m.ranks[0]!.candidates; c[1]!.chunk = c[0]!.chunk; },
    m => { m.ranks[0]!.candidates[0]!.chunk.documentId = 'unknown'; },
    m => { m.ranks[0]!.candidates[0]!.chunk.representationFingerprint = sha('wrong'); },
    m => { m.ranks[0]!.candidates[1]!.chunk = { ...m.ranks[0]!.candidates[1]!.chunk, locator: { ordinal: 99 } }; },
    m => { m.artifact.runs[0]!.metrics!.firstRelevantRank = 19; }, m => { m.artifact.runs[0]!.metrics!.ndcgAt10 = 1.1; },
    m => { m.artifact.runs[0]!.metrics!.chunkRecallAt10 = -0.5; }, m => { m.artifact.runs[0]!.metrics!.missingEvidenceGroupIds.push('private'); },
    m => { Object.assign(m.artifact.runs[0]!.metrics!, { hitAt10: '1' }); },
  ];
  for (const change of cases) { const m = fixture(); change(m); deny(() => prepare(api, wire(m))); }
});

test('strict canonical snapshots, explicit sizes and closed argument shapes', async () => {
  const api = await fresh(), w = wire(fixture());
  for (const bytes of [Buffer.from([0xff]), Buffer.from('NaN'), Buffer.from('Infinity'), Buffer.from('1e999'),
    Buffer.concat([Buffer.from([239, 187, 191]), w.input.artifact]), Buffer.concat([w.input.artifact, Buffer.from('\n')]),
    Buffer.from(w.input.artifact.toString().replace('{', '{"canonicalHash":"duplicate",')), Buffer.from('{}')]) {
    deny(() => api.prepareSyntheticAggregate({ ...w.input, artifact: bytes }, buf({ ...w.plan, artifactSha256: sha(bytes) })));
  }
  for (const source of [Buffer.alloc(0), Buffer.alloc(16 * 1024 * 1024 + 1), new Uint8Array(new SharedArrayBuffer(32))]) {
    deny(() => api.prepareSyntheticAggregate({ ...w.input, ranks: source }, w.planBytes));
  }
  const sixteen = Buffer.alloc(16 * 1024 * 1024);
  deny(() => api.prepareSyntheticAggregate({ ...w.input, ranks: sixteen, artifact: sixteen }, w.planBytes));
  deny(() => api.prepareSyntheticAggregate(w.input, buf({ ...w.plan, filters: ['risk'] })));
  deny(() => api.prepareSyntheticAggregate({ ...w.input, mean: 0.6 } as never, w.planBytes));
  let read = false;
  deny(() => api.prepareSyntheticAggregate({ ...w.input, get dataset() { read = true; return w.input.dataset; } }, w.planBytes));
  deny(() => api.prepareSyntheticAggregate(new Proxy(w.input, { get() { read = true; throw Error(secret); } }), w.planBytes));
  assert.equal(read, false);
});

test('no artifact, CSV, nested metadata, fractional percentages or alternate candidate bytes can be approved', async () => {
  const api = await fresh(), m = fixture(), w = wire(m), b = bootstrap([m]), ref = prepare(api, w), p = permit(w, b);
  const pub = JSON.parse(w.output.toString());
  for (const candidate of [w.input.artifact, buf({ ...pub, artifact: secret }), buf({ ...pub, profiles: [
    { ...pub.profiles[0], metadata: { detail: secret } }, pub.profiles[1]] }), buf({ ...pub, questionCount: 19 }),
    buf({ ...pub, profiles: [...pub.profiles].reverse() }), Buffer.from('queryId,split,hitAt10\n' + secret),
    Buffer.concat([w.output, Buffer.from('\n')]), ...[-1, 61, 60.5, 105, '60', null].map(value =>
      buf({ ...pub, profiles: [{ profile: 'small', hitAt10Pct: value }, pub.profiles[1]] }))]) {
    const candidateSha256 = sha(candidate);
    deny(() => authorizeBytes(api, ref, p, buf({ ...p.manifest, candidateSha256 }), { candidateSha256 }));
  }
  assert.deepEqual(Buffer.from(emit(api, ref, p)), w.output);
});

test('independent export key, exact DER and signature, purpose, binding and manifest digest', async () => {
  const api = await fresh(), m = fixture(), w = wire(m), b = bootstrap([m]), ref = prepare(api, w), p = permit(w, b);
  deny(() => api.emitReviewedSyntheticAggregate(ref, true as never, p.trust));
  deny(() => api.emitReviewedSyntheticAggregate(ref, p.signed, {} as never));
  for (const change of [{ purpose: 'final-evaluation' }, { purpose: 'seal-transition' }, { audience: 'network' },
    { maxExports: 2 }, { historySequence: 0.5 }, { schemaVersion: 'other' }, { policyVersion: 'other' }, { schema: 'other' },
    { unexpected: secret }, { bindingSha256: sha('different') }, { exportApprovalId: '../bad' }]) {
    const { maxExports: _max, schema: _schema, ...trusted } = change as Record<string, unknown>;
    deny(() => authorizeBytes(api, ref, p, buf({ ...p.manifest, ...change }), trusted));
  }
  for (const key of [sealKey, execKey]) {
    deny(() => authorizeBytes(api, ref, p, p.signed.manifest, {}, key));
    deny(() => api.emitReviewedSyntheticAggregate(ref, { ...p.signed, signature: sign(null, p.signed.manifest, key.privateKey) },
      { ...p.trust, exportPublicKeySpkiDer: der(key) }));
  }
  for (const bad of [Buffer.alloc(0), Buffer.alloc(257), Buffer.concat([der(exportKey), Buffer.from([0])])]) {
    deny(() => api.emitReviewedSyntheticAggregate(ref, p.signed, { ...p.trust, exportPublicKeySpkiDer: bad }));
  }
  for (const signature of [Buffer.alloc(63), Buffer.alloc(64), Buffer.alloc(65)]) {
    deny(() => api.emitReviewedSyntheticAggregate(ref, { ...p.signed, signature }, p.trust));
  }
  for (const bytes of [Buffer.concat([p.signed.manifest, Buffer.from('\n')]), Buffer.alloc(4097),
    Buffer.from(p.signed.manifest.toString().replace('{', '{"purpose":"aggregate-export",'))]) {
    deny(() => authorizeBytes(api, ref, p, bytes));
  }
  for (const key of Object.keys(p.expectation)) {
    const expect = { ...p.expectation } as Record<string, unknown>; delete expect[key];
    deny(() => api.emitReviewedSyntheticAggregate(ref, p.signed, { ...p.trust, expectations: buf(expect) }));
  }
  deny(() => api.emitReviewedSyntheticAggregate(ref, p.signed,
    { ...p.trust, expectations: buf({ ...p.expectation, manifestSha256: sha('wrong') }) }));
  assert.deepEqual(Buffer.from(emit(api, ref, p)), w.output);
});

test('strict UTC seconds, inclusive start and exclusive expiry; bad approvals do not consume', async () => {
  for (const good of [utc, '2000-01-01T23:59:59Z']) {
    const api = await fresh(), m = fixture(), w = wire(m), b = bootstrap([m]), ref = prepare(api, w), p = permit(w, b);
    const at = (now: string) => api.emitReviewedSyntheticAggregate(ref, p.signed,
      { ...p.trust, expectations: buf({ ...p.expectation, now }) });
    for (const bad of ['1999-12-31T23:59:59Z', end, '2000-01-03T00:00:00Z', '2000-02-30T00:00:00Z',
      utc.replace('Z', '.000Z'), utc.replace('Z', '+00:00')]) deny(() => at(bad));
    assert.deepEqual(Buffer.from(at(good)), w.output);
  }
});

test('key separation and strict SPKI even when independently pinned at bootstrap', async () => {
  const m = fixture(), w = wire(m);
  for (const keyBytes of [der(sealKey), der(execKey), Buffer.concat([der(exportKey), Buffer.from([0])]),
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' })]) {
    const api = await fresh(), b = bootstrap([m]), ref = prepare(api, w);
    b.exportKeySha256 = sha(keyBytes); const p = permit(w, b);
    deny(() => api.emitReviewedSyntheticAggregate(ref, p.signed, { ...p.trust, exportPublicKeySpkiDer: keyBytes }));
  }
});

test('same family or a single common stable member: concurrent candidates cannot both emit', async () => {
  for (const overlap of ['family', 'one-member']) {
    const api = await fresh(), a = fixture(), b = fixture('b', [3, 4]);
    if (overlap === 'family') b.family = a.family;
    else b.rows[19]!.memberId = a.rows[0]!.memberId;
    const seed = bootstrap([a, b]), w1 = wire(a), w2 = wire(b), r1 = prepare(api, w1), r2 = prepare(api, w2);
    const p1 = permit(w1, seed, 'one'), p2 = permit(w2, seed, 'two');
    const race = await Promise.allSettled([() => emit(api, r1, p1), () => emit(api, r2, p2)].map(fn => Promise.resolve().then(fn)));
    assert.deepEqual(race.map(r => r.status), ['fulfilled', 'rejected']);
    deny(() => emit(api, r2, permit(w2, seed, 'fresh-approval', p1.next)));
  }
});

test('disjoint releases need a fresh checkpoint; a new run or approval never buys another disclosure', async () => {
  const api = await fresh(), a = fixture(), b = fixture('b'), seed = bootstrap([a, b]), w1 = wire(a), w2 = wire(b);
  const r1 = prepare(api, w1), r2 = prepare(api, w2), p1 = permit(w1, seed);
  emit(api, r1, p1); deny(() => emit(api, r2, permit(w2, seed, 'two')));
  deny(() => emit(api, r2, permit(w2, seed, p1.manifest.exportApprovalId, p1.next)));
  const p2 = permit(w2, seed, 'two', p1.next); assert.deepEqual(Buffer.from(emit(api, r2, p2)), w2.output);
  a.runId = 'new-run'; const rerun = wire(a);
  deny(() => emit(api, prepare(api, rerun), permit(rerun, seed, 'three', p2.next)));
});

test('historical subset, reserved and uncertain records survive new names, contexts and policies', async () => {
  for (const status of ['ISSUED', 'RESERVED', 'SPENT_UNKNOWN']) {
    const api = await fresh(), old = fixture(), renamed = fixture('renamed');
    renamed.rows[19]!.memberId = old.rows[0]!.memberId;
    renamed.dataset.entries[19]!.queryId = 'HOLD-901'; renamed.rows[19]!.queryId = 'HOLD-901';
    renamed.ranks.slice(-2).forEach(r => { r.queryId = 'HOLD-901'; });
    renamed.artifact.runs.slice(-2).forEach(r => { r.queryId = 'HOLD-901'; });
    renamed.artifact.reproducibility.holdoutDatasetHash = canonicalSha256(renamed.dataset);
    const b = bootstrap([old, renamed], [legacy(old, 0, status)]), w = wire(renamed), ref = prepare(api, w);
    deny(() => emit(api, ref, permit(w, b)));
    b.records = []; deny(() => emit(api, ref, permit(w, b)));
    renamed.rows[19]!.memberId = 'invented'; const different = wire(renamed);
    deny(() => emit(api, prepare(api, different), permit(different, bootstrap([renamed]))));
  }
});

test('unknown registry mapping, incomplete or unresolvable history fails closed', async () => {
  const a = fixture(), w = wire(a);
  for (const change of [(b: Seed) => { b.complete = false; }, (b: Seed) => { b.releases[0]!.members.pop(); },
    (b: Seed) => { b.releases[0]!.members[0]!.memberId = 'unknown'; }, (b: Seed) => { b.releases[0]!.family = 'other'; },
    (b: Seed) => { b.releases[0]!.versionId = 'unknown'; }, (b: Seed) => { b.records[0]!.members = ['unmapped']; },
    (b: Seed) => { b.records[0]!.members = []; }, (b: Seed) => { b.records[0]!.status = 'deleted'; }]) {
    const api = await fresh(), prior = fixture('prior'), seed = bootstrap([a, prior], [legacy(prior, 1)]);
    change(seed); deny(() => emit(api, prepare(api, w), permit(w, seed)));
  }
});

test('failure after reservation is spent even with a fresh approval and current checkpoint', async t => {
  const api = await fresh(), a = fixture(), alias = fixture('alias'), disjoint = fixture('separate');
  alias.rows[0]!.memberId = a.rows[0]!.memberId;
  const seed = bootstrap([a, alias, disjoint]), w = wire(a), ref = prepare(api, w), p = permit(w, seed);
  // Isolated harness fault at final delivery; the product API has no injectable sink.
  const fault = t.mock.method(Uint8Array, 'from', () => { throw Error(secret); });
  try { deny(() => emit(api, ref, p)); assert.equal(fault.mock.callCount(), 1); } finally { fault.mock.restore(); }
  deny(() => emit(api, ref, p));
  for (const candidate of [w, wire(alias)]) {
    deny(() => emit(api, prepare(api, candidate), permit(candidate, seed, 'new-approval', p.next)));
  }
  const separate = wire(disjoint);
  assert.deepEqual(Buffer.from(emit(api, prepare(api, separate), permit(separate, seed, 'disjoint', p.next))), separate.output);
});

test('128 reservations including prior history: no eviction, reset or additional output', async () => {
  const api = await fresh(), old = fixture('old'), last = fixture('last'), extra = fixture('extra');
  const b = bootstrap([old, last, extra], Array.from({ length: 127 }, (_, i) => legacy(old, i)));
  const w = wire(last), p = permit(w, b, 'last'); emit(api, prepare(api, w), p);
  for (const m of [extra, old, last]) {
    const x = wire(m), ref = prepare(api, x); deny(() => emit(api, ref, permit(x, b, 'extra', p.next)));
    deny(() => emit(api, ref, permit(x, bootstrap([m]), 'reset')));
  }
});

test('bounded live candidate and registry storage; no sweeping old disclosure records', async () => {
  const api = await fresh(), m = fixture(), w = wire(m), b = bootstrap([m]), ref = prepare(api, w);
  for (let i = 1; i < 256; i++) prepare(api, w);
  deny(() => prepare(api, w));
  const oversized = { ...b, releases: Array.from({ length: 257 }, (_, i) => ({ ...stable(m), releaseId: 'alias-' + i })) };
  deny(() => emit(api, ref, permit(w, oversized)));
  assert.deepEqual(Buffer.from(emit(api, ref, permit(w, b))), w.output);
  deny(() => emit(api, prepare(api, w), permit(w, b)));
});

test('errors and logs disclose no content on either side of the approval boundary', async t => {
  const api = await fresh(), m = fixture(), w = wire(m), seed = bootstrap([m]), p = permit(w, seed);
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(k => t.mock.method(console, k, () => {}));
  const outs = [t.mock.method(process.stdout, 'write', () => true), t.mock.method(process.stderr, 'write', () => true)];
  try {
    const ref = prepare(api, w);
    deny(() => api.prepareSyntheticAggregate({ ...w.input, ranks: Buffer.from(secret) }, w.planBytes));
    deny(() => api.emitReviewedSyntheticAggregate(ref, { ...p.signed, manifest: Buffer.from(secret) }, p.trust));
    const out = emit(api, ref, p);
    assert.deepEqual(Buffer.from(out), publicBytes(60, 65)); out.fill(0);
    deny(() => emit(api, ref, p));
    assert.ok([...logs, ...outs].every(m => m.mock.callCount() === 0));
  } finally { for (const m of [...logs, ...outs]) m.mock.restore(); }
});

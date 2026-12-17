import { createHash, createPublicKey, verify } from 'node:crypto';
import { types } from 'node:util';

import { serializeResultArtifact, type DenseBenchmarkResultEnvelope } from './artifact.js';
import { canonicalJson, canonicalSha256 } from './canonical.js';
import { compareProfilePair } from './comparison.js';
import {
  DENSE_EVAL_SMALL_PROFILE_ID, DENSE_EVAL_LARGE_PROFILE_ID, DenseEvaluationError,
  type DenseEvalChunkPin, type DenseEvalEntry, type DenseEvalRunRecord, type RankedEvidenceCandidate,
} from './contracts.js';
import { chunkKey, parseDatasetEnvelope } from './dataset.js';
import { parseEvaluationLocator } from './evaluationLocator.js';
import { aggregateMetrics, evaluateRankedCandidates } from './metrics.js';

const schemaVersion = 'dense-synthetic-holdout-aggregate@1', policyVersion = 'whole20-hit10-once@1';
const mode = 'synthetic-only', audience = 'synthetic-memory@1', purpose = 'aggregate-export';
const profileIds = [DENSE_EVAL_SMALL_PROFILE_ID, DENSE_EVAL_LARGE_PROFILE_ID] as const;
const MiB = 1024 * 1024, maxCandidates = 256, maxReleases = 256, maxReservations = 128;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (value: unknown) => Buffer.from(canonicalJson(value), 'utf8');
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

function denied(): DenseEvaluationError {
  const error = new DenseEvaluationError('PRIVATE_AGGREGATE_EXPORT_DENIED');
  error.stack = error.name + ': ' + error.code;
  return error;
}
function check(ok: unknown): asserts ok { if (!ok) throw denied(); }
type Obj = Record<string, unknown>;
// Only byte buffers and plain, own data slots cross the JS boundary; never call user getters.
function record(v: unknown): Obj {
  check(v && typeof v === 'object' && !types.isProxy(v)
    && [null, Object.prototype].includes(Object.getPrototypeOf(v)));
  return v as Obj;
}
function exact(v: unknown, keys: string): Obj {
  const o = record(v), names = keys.split(' ');
  check(Reflect.ownKeys(o).length === names.length && names.every(k => {
    const d = Object.getOwnPropertyDescriptor(o, k);
    return d && d.enumerable && Object.hasOwn(d, 'value');
  }));
  return o;
}
const typedProto = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedProto, 'byteLength')!.get!;
const backing = Object.getOwnPropertyDescriptor(typedProto, 'buffer')!.get!;
function copy(v: unknown, max: number): Buffer {
  check(types.isUint8Array(v) && !types.isSharedArrayBuffer(backing.call(v)));
  const n: number = byteLength.call(v);
  check(n > 0 && n <= max);
  return Buffer.from(new Uint8Array(v).buffer);
}
function json(bytes: Buffer): unknown {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  // Round-trip bytes also reject duplicate keys, BOM, trailing whitespace and alternate numbers.
  check(encode(value).equals(bytes));
  return value;
}
function list(v: unknown, min: number, max = min): unknown[] {
  check(Array.isArray(v) && v.length >= min && v.length <= max); return v;
}
function str(v: unknown, max = 128): string {
  check(typeof v === 'string' && v.length > 0 && v.length <= max); return v;
}
function pattern(v: unknown, re: RegExp, max: number): string {
  const s = str(v, max); check(re.test(s) && !/\s/u.test(s)); return s;
}
const id = (v: unknown) => pattern(v, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 64);
const qid = (v: unknown) => pattern(v, /^HOLD-\d{3}$/, 8);
const digest = (v: unknown) => pattern(v, /^[0-9a-f]{64}$/, 64);
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max); return v;
}
function utc(v: unknown): number {
  const s = pattern(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 20), ms = Date.parse(s);
  check(Number.isFinite(ms) && new Date(ms).toISOString().replace('.000Z', 'Z') === s); return ms;
}
function distinct<T>(values: readonly T[]) { check(new Set(values).size === values.length); }

interface Member { queryId: string; memberId: string }
function member(v: Obj): Member { return { queryId: qid(v.queryId), memberId: id(v.memberId) }; }
function checkMembers(m: readonly Member[]) {
  distinct(m.map(x => x.queryId)); distinct(m.map(x => x.memberId));
}
function document(v: unknown) {
  const o = exact(v, 'documentId representationFingerprint');
  return { documentId: str(o.documentId), representationFingerprint: digest(o.representationFingerprint) };
}
function plannedRow(v: unknown) {
  const o = exact(v, 'queryId memberId scopeFingerprint documents');
  const documents = list(o.documents, 1, 32).map(document);
  distinct(documents.map(d => d.documentId));
  return { ...member(o), scopeFingerprint: digest(o.scopeFingerprint), documents };
}
type PlannedRow = ReturnType<typeof plannedRow>;

function measuredPlan(v: unknown) {
  const p = exact(v, 'mode state runId releaseId versionId generation family codeRevision configSha256 datasetSha256 artifactSha256 ranksSha256 reproducibilitySha256 fingerprints rows');
  check(p.mode === mode && p.state === 'MEASURED');
  const rows = list(p.rows, 20).map(plannedRow); checkMembers(rows);
  const fingerprints = list(p.fingerprints, 2).map(digest); distinct(fingerprints);
  return { runId: id(p.runId), releaseId: id(p.releaseId), versionId: id(p.versionId),
    generation: integer(p.generation, 1), family: id(p.family),
    codeRevision: pattern(p.codeRevision, /^[0-9a-f]{40}$/, 40), configSha256: digest(p.configSha256),
    datasetSha256: digest(p.datasetSha256), artifactSha256: digest(p.artifactSha256),
    ranksSha256: digest(p.ranksSha256), reproducibilitySha256: digest(p.reproducibilitySha256), fingerprints, rows };
}
type Plan = ReturnType<typeof measuredPlan>;

function measuredArtifact(bytes: Buffer, p: Plan, holdoutHash: string) {
  const a = exact(json(bytes), 'payload canonicalHash'), body = exact(a.payload, 'schemaVersion reproducibility runs failures decision');
  list(body.runs, 40); list(body.failures, 0);
  check(['LARGE_CANDIDATE_WINNER', 'SMALL_OR_HOLD', 'INCONCLUSIVE'].includes(str(body.decision)));
  const r = exact(body.reproducibility, 'gitSha datasetVersion devDatasetHash holdoutDatasetHash benchmarkConfigVersion benchmarkConfigHash profiles postgresqlVersion pgvectorVersion host pricingSnapshotId startedAt completedAt');
  check(canonicalSha256(r) === p.reproducibilitySha256 && r.gitSha === p.codeRevision
    && r.datasetVersion === p.versionId && r.holdoutDatasetHash === holdoutHash && r.benchmarkConfigHash === p.configSha256);
  digest(r.devDatasetHash);
  for (const k of ['datasetVersion', 'benchmarkConfigVersion', 'postgresqlVersion', 'pgvectorVersion', 'pricingSnapshotId']) str(r[k]);
  check(utc(r.startedAt) <= utc(r.completedAt));
  const host = exact(r.host, 'os architecture cpuModel cpuCount memoryBytes');
  for (const k of ['os', 'architecture', 'cpuModel']) str(host[k]);
  integer(host.cpuCount, 1); pattern(host.memoryBytes, /^[1-9]\d*$/, 24);
  list(r.profiles, 2).forEach((item, i) => {
    const profile = exact(item, 'profileId profileFingerprint requestedModel responseModel');
    check(profile.profileId === profileIds[i] && profile.profileFingerprint === p.fingerprints[i]);
    str(profile.requestedModel); str(profile.responseModel);
  });
  check(serializeResultArtifact(a as unknown as DenseBenchmarkResultEnvelope) === bytes.toString('utf8'));
  return list(body.runs, 40);
}

function scopedPin(pin: DenseEvalChunkPin, e: DenseEvalEntry, row: PlannedRow) {
  check(pin.corpCode === e.company.corpCode && pin.symbol === e.company.symbol && row.documents.some(d =>
    d.documentId === pin.documentId && d.representationFingerprint === pin.representationFingerprint));
}
function ranked(v: unknown, e: DenseEvalEntry, row: PlannedRow, known: Map<string, string>): RankedEvidenceCandidate {
  const o = exact(v, Object.hasOwn(record(v), 'modality') ? 'rank chunk modality' : 'rank chunk');
  if (Object.hasOwn(o, 'modality')) check(o.modality === 'dense');
  integer(o.rank, 1, 20);
  const c = exact(o.chunk, 'provider corpCode symbol receiptNumber documentId chunkId contentHash representationFingerprint parserVersion chunkerVersion schemaVersion sectionPath locator');
  check(c.provider === 'opendart-fss'); pattern(c.receiptNumber, /^\d{14}$/, 14);
  for (const key of ['documentId', 'chunkId', 'parserVersion', 'chunkerVersion', 'schemaVersion']) str(c[key], 256);
  digest(c.contentHash); digest(c.representationFingerprint); list(c.sectionPath, 1, 16).forEach(s => str(s, 200));
  parseEvaluationLocator(c.locator);
  const pin = c as unknown as DenseEvalChunkPin; scopedPin(pin, e, row);
  const annotation = known.get(chunkKey(pin)); check(annotation === undefined || annotation === canonicalJson(pin));
  return o as unknown as RankedEvidenceCandidate;
}
function pairs(rows: unknown[], keys: string) {
  const result = new Map<string, Obj>();
  for (const item of rows) {
    const o = exact(item, keys), profile = profileIds.findIndex(p => p === o.profileId);
    const key = qid(o.queryId) + ':' + profile;
    check(profile >= 0 && !result.has(key)); result.set(key, o);
  }
  return result;
}
function recalculate(p: Plan, entries: readonly DenseEvalEntry[], rawRuns: unknown[], sidecar: unknown) {
  const s = exact(sidecar, 'schema runId releaseId versionId generation rows');
  check(s.schema === 'synthetic-ranks@1' && s.runId === p.runId && s.releaseId === p.releaseId
    && s.versionId === p.versionId && s.generation === p.generation);
  const traces = pairs(list(s.rows, 40), 'queryId profileId candidates');
  const runs = pairs(rawRuns, 'queryId split categories company profileId profileFingerprint topK scopeFingerprint documents status metrics');
  const byProfile: [DenseEvalRunRecord[], DenseEvalRunRecord[]] = [[], []];
  for (const row of p.rows) {
    const e = entries.find(x => x.queryId === row.queryId);
    check(e && e.review.status === 'sealed' && e.evidenceGroups.length > 0);
    const known = new Map<string, string>();
    for (const group of e.evidenceGroups) for (const pin of group.acceptableChunks) {
      scopedPin(pin, e, row); known.set(chunkKey(pin), canonicalJson(pin));
    }
    const pair = profileIds.map((_, i) => {
      const key = row.queryId + ':' + i, run = runs.get(key), trace = traces.get(key);
      check(run && trace && run.split === 'holdout' && run.status === 'valid' && run.topK === 20
        && run.profileFingerprint === p.fingerprints[i] && run.scopeFingerprint === row.scopeFingerprint
        && equal(run.documents, row.documents) && equal(run.company, e.company));
      const categories = list(run.categories, e.categories.length).map(x => str(x));
      check(equal(categories.sort(), [...e.categories].sort()));
      const rankedRows = list(trace.candidates, 0, 20).map(x => ranked(x, e, row, known));
      const metrics = evaluateRankedCandidates(e, rankedRows, 20);
      check(equal(run.metrics, metrics)); // Includes group lists, null rank, chunk recall and every private metric.
      return { ...run, metrics } as unknown as DenseEvalRunRecord;
    });
    check(compareProfilePair(pair[0]!, pair[1]!).status === 'valid');
    byProfile[0].push(pair[0]!); byProfile[1].push(pair[1]!);
  }
  return byProfile.map(rows => {
    const s = rows.reduce((sum, r) => sum + r.metrics!.hitAt10, 0), a = aggregateMetrics(rows);
    check(a.sampleCount === 20 && a.validCount === 20 && a.invalidCount === 0 && a.meanHitAt10 === s / 20);
    return integer(s, 0, 20);
  });
}

function projection(hits: number[]) {
  check(hits.length === 2);
  return encode({ schemaVersion, policyVersion, mode, split: 'holdout', questionCount: 20,
    profiles: ['small', 'large'].map((profile, i) => ({ profile, hitAt10Pct: 5 * integer(hits[i], 0, 20) })) });
}
interface Candidate {
  hits: number[]; bytes: Buffer; binding: string; family: string; releaseId: string; versionId: string; members: Member[];
}
declare const opaque: unique symbol;
type Ref = { readonly [opaque]: true };
const candidates = new Map<Ref, Candidate>();
// Identity only: native structured clone rejects proxies and JSON must not manufacture a lookalike receipt.
const nonSerializable: ProxyHandler<Ref> = { get: (_target, prop) =>
  prop === 'toJSON' ? () => { throw denied(); } : undefined };
type Prepared = { readonly status: 'PRIVATE_NOT_RUN' } | { readonly status: 'PRIVATE_CANDIDATE'; readonly ref: Ref };
type Input = { state: 'NOT_RUN' } | { dataset: Uint8Array; artifact: Uint8Array; ranks: Uint8Array };

/** A plan is independent canonical JSON from the synthetic harness, not an execution receipt. */
export function prepareSyntheticAggregate(privateInput: Input, trustedPlan: Uint8Array): Prepared {
  try {
    const planBytes = copy(trustedPlan, MiB), raw = record(json(planBytes));
    if (raw.state === 'NOT_RUN') {
      exact(raw, 'mode state runId releaseId'); id(raw.runId); id(raw.releaseId);
      check(raw.mode === mode && exact(privateInput, 'state').state === 'NOT_RUN');
      return { status: 'PRIVATE_NOT_RUN' };
    }
    const p = measuredPlan(raw), input = exact(privateInput, 'dataset artifact ranks');
    check(candidates.size < maxCandidates);
    const data = copy(input.dataset, 16 * MiB), artifact = copy(input.artifact, 16 * MiB);
    const ranks = copy(input.ranks, Math.min(16 * MiB, 32 * MiB - data.length - artifact.length));
    check(sha(data) === p.datasetSha256
      && sha(artifact) === p.artifactSha256 && sha(ranks) === p.ranksSha256);
    const env = record(json(data)), payload = record(env.payload);
    check(payload.targetCount === 20);
    for (const item of list(payload.entries, 20)) {
      const e = record(item); integer(record(e.review).reviewRoundCount, 2);
      for (const g of list(e.evidenceGroups, 1, 16)) list(record(g).acceptableChunks, 1, 20);
    }
    const dataset = parseDatasetEnvelope(env, 'holdout'); check(equal(dataset, env));
    const hits = recalculate(p, dataset.payload.entries, measuredArtifact(artifact, p, dataset.canonicalHash), json(ranks));
    const members = p.rows.map(({ queryId, memberId }) => ({ queryId, memberId }));
    const memberSetDigest = canonicalSha256({ domain: 'i3-members@1', members: members.map(m => m.memberId).sort() });
    const binding = canonicalSha256({ domain: 'i3-binding@1', family: p.family, memberSetDigest, runId: p.runId,
      releaseId: p.releaseId, versionId: p.versionId, generation: p.generation, holdoutHash: dataset.canonicalHash,
      datasetSha256: p.datasetSha256, artifactSha256: p.artifactSha256, ranksSha256: p.ranksSha256,
      planSha256: sha(planBytes), codeRevision: p.codeRevision, configSha256: p.configSha256 });
    const ref = new Proxy(Object.freeze(Object.create(null)) as Ref, nonSerializable);
    candidates.set(ref, { hits, bytes: projection(hits), binding, family: p.family,
      releaseId: p.releaseId, versionId: p.versionId, members });
    return { status: 'PRIVATE_CANDIDATE', ref };
  } catch { throw denied(); }
}

interface RegistryEntry { family: string; members: Map<string, string> }
interface Reservation {
  family: string; members: string[]; exportApprovalId: string; candidateSha256: string; bindingSha256: string;
  policyVersion: string; audience: string; status: 'ISSUED' | 'RESERVED' | 'SPENT_UNKNOWN';
}
interface History {
  seed: string; keyHash: string; registry: Map<string, RegistryEntry>;
  records: readonly Reservation[]; head: string;
}
let history: History | undefined;
const releaseKey = (release: string, version: string) => release + ':' + version;

// Bootstrap is held by the independent in-memory harness, never supplied by the result producer.
// At most 256 release aliases x 20 identities; at most 128 prior + new reservations, never evicted.
function readSeed(bytes: Buffer, seed: string): History {
  const b = exact(json(bytes), 'domain complete exportKeySha256 sealKeySha256 executionKeySha256 releases records');
  check(b.domain === 'i3-synthetic-history@1' && b.complete === true);
  const keyHash = digest(b.exportKeySha256);
  distinct([keyHash, digest(b.sealKeySha256), digest(b.executionKeySha256)]);
  const registry = new Map<string, RegistryEntry>(), known = new Map<string, Set<string>>();
  for (const item of list(b.releases, 1, maxReleases)) {
    const r = exact(item, 'releaseId versionId family members');
    const key = releaseKey(id(r.releaseId), id(r.versionId)), family = id(r.family);
    const members = list(r.members, 20).map(x => member(exact(x, 'queryId memberId')));
    checkMembers(members); check(!registry.has(key));
    registry.set(key, { family, members: new Map(members.map(m => [m.queryId, m.memberId])) });
    const ids = known.get(family) ?? new Set<string>();
    for (const m of members) ids.add(m.memberId);
    known.set(family, ids);
  }
  const records: Reservation[] = list(b.records, 0, maxReservations).map(item => {
    const r = exact(item, 'family members exportApprovalId candidateSha256 bindingSha256 policyVersion audience status');
    const family = id(r.family), members = list(r.members, 1, 20).map(id); distinct(members);
    check(members.every(m => known.get(family)?.has(m))
      && (r.status === 'ISSUED' || r.status === 'RESERVED' || r.status === 'SPENT_UNKNOWN'));
    return { family, members, exportApprovalId: id(r.exportApprovalId), candidateSha256: digest(r.candidateSha256),
      bindingSha256: digest(r.bindingSha256), policyVersion: str(r.policyVersion), audience: str(r.audience), status: r.status };
  });
  distinct(records.map(r => r.exportApprovalId));
  return { seed, keyHash, registry, records, head: canonicalSha256({ domain: 'i3-history-seed@1', bootstrapSha256: seed }) };
}
interface SignedExport { manifest: Uint8Array; signature: Uint8Array }
interface SyntheticExportTrust { bootstrap: Uint8Array; expectations: Uint8Array; exportPublicKeySpkiDer: Uint8Array }

/** In-process synthetic memory return only. No durable history, issuer authentication, or delivery guarantee. */
export function emitReviewedSyntheticAggregate(ref: Ref, signedExportApproval: SignedExport,
  trustedExportContext: SyntheticExportTrust): Uint8Array {
  try {
    const c = candidates.get(ref); check(c);
    const trust = exact(trustedExportContext, 'bootstrap expectations exportPublicKeySpkiDer');
    const seed = copy(trust.bootstrap, 2 * MiB), der = copy(trust.exportPublicKeySpkiDer, 256);
    const t = exact(json(copy(trust.expectations, 4096)),
      'schemaVersion policyVersion purpose audience exportApprovalId candidateSha256 bindingSha256 manifestSha256 bootstrapSha256 historyHeadSha256 historySequence notBefore expiresAt now');
    check(t.schemaVersion === schemaVersion && t.policyVersion === policyVersion && t.purpose === purpose && t.audience === audience);
    const seedDigest = digest(t.bootstrapSha256);
    check(sha(seed) === seedDigest);
    const h = history ?? readSeed(seed, seedDigest);
    check(h.seed === seedDigest && sha(der) === h.keyHash);
    const historyHeadSha256 = digest(t.historyHeadSha256), historySequence = integer(t.historySequence, 0, maxReservations);
    check(h.head === historyHeadSha256 && h.records.length === historySequence);
    const key = createPublicKey({ format: 'der', type: 'spki', key: der });
    check(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der));
    history = h; // Pin the first valid independent registry even if the subsequent approval is rejected.
    const release = h.registry.get(releaseKey(c.releaseId, c.versionId));
    check(release && release.family === c.family && c.members.every(m => release.members.get(m.queryId) === m.memberId));
    const signed = exact(signedExportApproval, 'manifest signature');
    const manifest = copy(signed.manifest, 4096), signature = copy(signed.signature, 64);
    const now = utc(t.now), exportApprovalId = id(t.exportApprovalId);
    check(now >= utc(t.notBefore) && now < utc(t.expiresAt) && signature.length === 64);
    const candidateSha256 = digest(t.candidateSha256), bindingSha256 = digest(t.bindingSha256);
    check(c.bytes.length <= 1024 && c.bytes.equals(projection(c.hits)) && sha(c.bytes) === candidateSha256
      && c.binding === bindingSha256 && sha(manifest) === digest(t.manifestSha256));
    const expected = { schema: 'private-holdout-aggregate-export-approval@1', purpose, audience, exportApprovalId,
      schemaVersion, policyVersion, candidateSha256, bindingSha256, historyHeadSha256, historySequence,
      notBefore: t.notBefore, expiresAt: t.expiresAt, maxExports: 1 };
    check(manifest.equals(encode(expected)) && verify(null, manifest, key, signature));

    // Single synchronous CAS. The checkpoint commits to consumption, not to successful delivery.
    // Immutable construction before publishing the new history avoids a partially populated exclusion index.
    const members = c.members.map(m => m.memberId).sort(), ids = new Set(members);
    check(history === h && h.head === historyHeadSha256 && h.records.length === historySequence
      && historySequence < maxReservations && !h.records.some(r => r.exportApprovalId === exportApprovalId
        || r.family === c.family || r.members.some(m => ids.has(m))));
    const reservation: Reservation = { family: c.family, members, exportApprovalId, candidateSha256, bindingSha256,
      policyVersion, audience, status: 'RESERVED' };
    const head = canonicalSha256({ domain: 'i3-history-reservation@1', previous: h.head,
      sequence: historySequence + 1, reservation });
    history = { ...h, head, records: [...h.records, reservation] };
    try {
      candidates.delete(ref);
      const output = Uint8Array.from(c.bytes);
      reservation.status = 'ISSUED';
      return output;
    } catch {
      reservation.status = 'SPENT_UNKNOWN';
      throw denied();
    }
  } catch { throw denied(); }
}

import { createPublicKey, verify } from 'node:crypto';
import { types } from 'node:util';

import { canonicalSha256 } from './canonical.js';
import { verifyPrivateHoldoutReleaseCandidate } from './privateHoldoutReleaseCandidate.js';
import { digest, encode, fields, sha256 } from './privateHoldoutSyntheticRunnerAuthorization.js';
import type { SealApprovalArtifacts } from './privateHoldoutTrustedSealApproval.js';

type Result = 'SYNTHETIC_CURRENT' | 'ALREADY_RECORDED' | 'IN_DOUBT' | 'DENIED';
type Input = SealApprovalArtifacts & { readonly devBytes: Uint8Array };
interface SignedPublication { readonly manifest: Uint8Array; readonly signature: Uint8Array }
interface IndependentTrust {
  readonly expectations: Uint8Array;
  readonly sealPublicKeySpkiDer: Uint8Array;
  readonly publicationPublicKeySpkiDer: Uint8Array;
}

const policyVersion = 'synthetic-publication@1', schema = 'private-holdout-publication@1';
const purpose = 'publish-private-release', mode = 'synthetic-only';
const datasetLimit = 16 * 1024 * 1024, maxReservations = 4, maxRevision = 1024;
const names = ['dev/dataset.json', 'holdout/dataset.json', 'publication.json', 'publication.sig',
  'seal.json', 'seal.sig'] as const;
type Files = Readonly<Record<typeof names[number], Buffer>>;
interface Evidence { pending: Buffer; ledger: Buffer; verification: Buffer }
const installationDomain = 'private-holdout-installation@1';

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('DENIED');
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const backing = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!;

// Never invoke caller-supplied accessors, iterators or species constructors.
function own(v: unknown, limit: number, exact = false): Buffer {
  requireValid(!types.isProxy(v) && types.isUint8Array(v) && !types.isSharedArrayBuffer(backing.call(v)));
  const n: number = byteLength.call(v);
  requireValid(n > 0 && n <= limit && (!exact || n === limit));
  return Buffer.from(new Uint8Array(v).buffer);
}

function parse(bytes: Buffer): unknown {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  requireValid(encode(value).equals(bytes));
  return value;
}

function id(v: unknown) {
  requireValid(typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v));
  return v;
}

function utc(v: unknown) {
  requireValid(typeof v === 'string' && v.length === 20 && new Date(v).toISOString().replace('.000Z', 'Z') === v);
  return v;
}

function pair(v: unknown) {
  const d = fields(v, 'fileSha256 canonicalHash');
  return { fileSha256: digest(d.fileSha256), canonicalHash: digest(d.canonicalHash) };
}

// The independent channel supplies the entire target, not just a hash carried with the signature.
function expected(bytes: Buffer) {
  const e = fields(parse(bytes), 'manifest manifestSha256');
  const m = fields(e.manifest, 'schema purpose mode policyVersion maxPublications streamId publicationApprovalId '
    + 'releaseId pendingVersionId sealedVersionId releaseGeneration previousCheckpoint sealApprovalId '
    + 'sealManifestSha256 sealSignatureSha256 pending ledgerFileSha256 dev holdout verificationRecordSha256 '
    + 'issuerVersion notBefore expiresAt');
  requireValid(m.schema === schema && m.purpose === purpose && m.mode === mode
    && m.policyVersion === policyVersion && m.maxPublications === 1);
  const releaseGeneration = m.releaseGeneration;
  requireValid(typeof releaseGeneration === 'number' && Number.isSafeInteger(releaseGeneration) && releaseGeneration > 0);
  const manifest = {
    schema, purpose, mode, policyVersion, maxPublications: 1, streamId: id(m.streamId),
    publicationApprovalId: id(m.publicationApprovalId), releaseId: id(m.releaseId),
    pendingVersionId: id(m.pendingVersionId), sealedVersionId: id(m.sealedVersionId),
    releaseGeneration, previousCheckpoint: digest(m.previousCheckpoint), sealApprovalId: id(m.sealApprovalId),
    sealManifestSha256: digest(m.sealManifestSha256), sealSignatureSha256: digest(m.sealSignatureSha256),
    pending: pair(m.pending), ledgerFileSha256: digest(m.ledgerFileSha256), dev: pair(m.dev), holdout: pair(m.holdout),
    verificationRecordSha256: digest(m.verificationRecordSha256), issuerVersion: id(m.issuerVersion),
    notBefore: utc(m.notBefore), expiresAt: utc(m.expiresAt),
  };
  requireValid(manifest.notBefore < manifest.expiresAt && manifest.releaseId.startsWith('synthetic-')
    && new Set(identifiers(manifest)).size === 5);
  return { manifest, manifestSha256: digest(e.manifestSha256) };
}
type Target = ReturnType<typeof expected>['manifest'];
function identifiers(m: Target) {
  return [m.publicationApprovalId, m.sealApprovalId, m.releaseId, m.pendingVersionId, m.sealedVersionId];
}

function verificationRecord(result: ReturnType<typeof verifyPrivateHoldoutReleaseCandidate>) {
  const { devCount, holdoutCount, passedEventCount, coverageWarnings } = result;
  requireValid(devCount === 40 && holdoutCount === 20 && passedEventCount === 40);
  return encode({ schema: 'private-holdout-publication-verification@1', policyVersion,
    verifierRevision: 'i1a@6f31195a0e9ebbb18541d150994e857880b87e39',
    candidate: 'PASS', sealTransition: 'PASS', reviewLedger: 'PASS', devCount, holdoutCount, passedEventCount,
    warnings: [...coverageWarnings].sort() });
}

function verifyCandidate(input: Input, signed: SignedPublication, trust: IndependentTrust, pins: Pins) {
  const i = fields(input, 'devBytes pendingBytes sealedCandidateBytes ledgerBytes manifestBytes signatureBytes');
  const s = fields(signed, 'manifest signature');
  const t = fields(trust, 'expectations sealPublicKeySpkiDer publicationPublicKeySpkiDer');
  const dev = own(i.devBytes, datasetLimit);
  const seal = { pendingBytes: own(i.pendingBytes, datasetLimit), sealedCandidateBytes: own(i.sealedCandidateBytes, datasetLimit),
    ledgerBytes: own(i.ledgerBytes, 65536), manifestBytes: own(i.manifestBytes, 4096), signatureBytes: own(i.signatureBytes, 64, true) };
  const manifest = own(s.manifest, 8192), signature = own(s.signature, 64, true);
  const sealKey = own(t.sealPublicKeySpkiDer, 256), publicationKey = own(t.publicationPublicKeySpkiDer, 256);
  const { manifest: m, manifestSha256 } = expected(own(t.expectations, 9216));
  requireValid(pins.streamId === m.streamId && pins.issuerVersion === m.issuerVersion
    && sha256(publicationKey) === pins.publicationKey && sha256(sealKey) === pins.sealKey
    && manifest.equals(encode(m)) && sha256(manifest) === manifestSha256);
  const key = createPublicKey({ key: publicationKey, type: 'spki', format: 'der' });
  requireValid(key.asymmetricKeyType === 'ed25519' && publicationKey.equals(key.export({ type: 'spki', format: 'der' }))
    && verify(null, manifest, key, signature));

  const result = verifyPrivateHoldoutReleaseCandidate(seal, {
    approvalId: m.sealApprovalId, manifestSha256: m.sealManifestSha256, publicKeySpkiDer: sealKey,
    releaseId: m.releaseId, pendingVersionId: m.pendingVersionId, sealedVersionId: m.sealedVersionId,
  }, dev, m.dev);
  // I1a verified this exact seal. Bind the fields absent from its summary as well.
  const verifiedSeal = parse(seal.manifestBytes) as Record<string, unknown>;
  requireValid(result.releaseId === m.releaseId && result.approvalId === m.sealApprovalId
    && result.sealedVersionId === m.sealedVersionId && verifiedSeal.pendingVersionId === m.pendingVersionId
    && result.manifestSha256 === m.sealManifestSha256 && sha256(seal.manifestBytes) === m.sealManifestSha256
    && sha256(seal.signatureBytes) === m.sealSignatureSha256 && verifiedSeal.pendingCanonicalHash === m.pending.canonicalHash
    && verifiedSeal.pendingFileSha256 === m.pending.fileSha256 && sha256(seal.pendingBytes) === m.pending.fileSha256
    && verifiedSeal.ledgerFileSha256 === m.ledgerFileSha256 && sha256(seal.ledgerBytes) === m.ledgerFileSha256
    && result.devFileSha256 === m.dev.fileSha256 && sha256(dev) === m.dev.fileSha256 && result.devCanonicalHash === m.dev.canonicalHash
    && result.holdoutFileSha256 === m.holdout.fileSha256 && sha256(seal.sealedCandidateBytes) === m.holdout.fileSha256
    && result.holdoutCanonicalHash === m.holdout.canonicalHash);
  const verification = own(verificationRecord(result), 4096);
  requireValid(sha256(verification) === m.verificationRecordSha256);
  const files: Files = { 'dev/dataset.json': dev, 'holdout/dataset.json': seal.sealedCandidateBytes,
    'seal.json': seal.manifestBytes, 'seal.sig': seal.signatureBytes, 'publication.json': manifest, 'publication.sig': signature };
  const evidence: Evidence = { pending: seal.pendingBytes, ledger: seal.ledgerBytes, verification };
  return { m, manifestSha256, files, evidence };
}

function installationDigest(files: Files) {
  requireValid(Object.keys(files).length === names.length);
  return canonicalSha256({ domain: installationDomain,
    files: names.map(name => ({ name, length: files[name].length, sha256: sha256(files[name]) })) });
}
function evidenceDigest(e: Evidence) {
  return canonicalSha256({ domain: 'private-holdout-evidence@1', pending: sha256(e.pending),
    ledger: sha256(e.ledger), verification: sha256(e.verification) });
}

interface Pins { streamId: string; issuerVersion: string; sealKey: string; publicationKey: string }
interface Entry {
  target: Target; digest: string; fence: number; installation: string; evidence: string;
  status: 'RESERVED' | 'COMMITTED' | 'ABORTED';
}
interface Journal {
  checkpoint: string; revision: number; highWater: number; fence: number;
  current: string | null; records: readonly Entry[]; revoked: readonly string[];
}
interface Medium {
  journal: Journal;
  staging: ReadonlyMap<number, Files>;
  installations: ReadonlyMap<string, { files: Files; fence: number }>;
  evidence: ReadonlyMap<number, Evidence>;
}
interface Witness {
  pins: Pins; latest: string | null; now: string; blocked: boolean;
}

// Only the medium is subject to simulated restoration. No request can supply or reset this authority.
let witness: Witness | undefined;
let medium: Medium;
let previous: Medium;
let operator: SyntheticPublicationHarness;
let interruption: { fence: number; kind: 'stop' | 'lose-response' } | undefined;

function intact(record: Entry, files: Files | undefined) {
  const evidence = medium.evidence.get(record.fence);
  return files && evidence && installationDigest(files) === record.installation
    && evidenceDigest(evidence) === record.evidence;
}
function installed(record: Entry) {
  const slot = medium.installations.get(record.target.releaseId);
  return slot?.fence === record.fence && intact(record, slot.files);
}
function consistent() {
  try {
    const j = medium.journal;
    if (!witness || witness.blocked || witness.latest !== canonicalSha256(j)) return false;
    const current = j.records.find(r => r.digest === j.current);
    return j.current === null || !!(current?.status === 'COMMITTED' && installed(current));
  } catch { return false; }
}

// Each hash-chain delta commits to the complete signed target through its digest.
// The independent witness also remembers the hash of the materialized journal.
function transition(before: Journal, change: object, updates: Partial<Journal>) {
  requireValid(witness && medium.journal === before && before.revision < maxRevision && consistent());
  const checkpoint = canonicalSha256({ domain: 'private-holdout-checkpoint@1', previous: before.checkpoint, change });
  const journal = { ...before, ...updates, checkpoint, revision: before.revision + 1 };
  const next = { ...witness, latest: canonicalSha256(journal) };
  // One synchronous commit point: no callbacks, throws or yields between assignments.
  medium = { ...medium, journal };
  witness = next;
}

function active(j: Journal) {
  return j.records.find(r => r.status === 'RESERVED');
}
function validNow(m: Target) {
  return witness && !witness.blocked && witness.now >= m.notBefore && witness.now < m.expiresAt
    && !medium.journal.revoked.includes(m.publicationApprovalId);
}

function reserve(candidate: ReturnType<typeof verifyCandidate>) {
  const { m, manifestSha256, files, evidence } = candidate, j = medium.journal;
  const ids = new Set(identifiers(m));
  requireValid(!active(j) && validNow(m) && j.revision <= maxRevision - 2 && j.highWater < maxReservations
    && j.checkpoint === m.previousCheckpoint && j.highWater + 1 === m.releaseGeneration
    && !medium.installations.has(m.releaseId)
    && j.records.every(r => !identifiers(r.target).some(key => ids.has(key))));
  const record: Entry = { target: m, digest: manifestSha256, fence: j.fence + 1, status: 'RESERVED',
    installation: installationDigest(files), evidence: evidenceDigest(evidence) };
  const snapshot = medium;
  transition(j, { kind: 'RESERVED', digest: record.digest, fence: record.fence,
    installation: record.installation, evidence: record.evidence },
  { records: [...j.records, record], fence: record.fence, highWater: m.releaseGeneration });
  previous = snapshot;
  return { record, reserved: medium.journal };
}

// A cancelled writer loses its fence even if a more recent request targets the same slot.
function finish(record: Entry, status: 'ABORTED' | 'COMMITTED') {
  const j = medium.journal;
  requireValid(active(j) === record && j.fence === record.fence);
  transition(j, { kind: status, digest: record.digest }, {
    records: j.records.map(r => r === record ? { ...record, status } : r),
    current: status === 'COMMITTED' ? record.digest : j.current,
    fence: status === 'ABORTED' ? j.fence + 1 : j.fence,
  });
}

function writerCheck(record: Entry, reserved: Journal): Result | undefined {
  if (!consistent()) return 'IN_DOUBT';
  const j = medium.journal;
  if (j.fence !== record.fence || active(j) !== record) return 'DENIED';
  if (interruption?.fence === record.fence && interruption.kind === 'stop') {
    interruption = undefined;
    return 'IN_DOUBT';
  }
  if (j.revision !== reserved.revision || j.current !== reserved.current || j.checkpoint !== reserved.checkpoint
    || !validNow(record.target)) {
    finish(record, 'ABORTED');
    return 'DENIED';
  }
}

function lookup(approval: string, hash: string, candidate?: ReturnType<typeof verifyCandidate>): Result | undefined {
  if (!consistent()) return 'IN_DOUBT';
  const record = medium.journal.records.find(r => r.target.publicationApprovalId === approval);
  if (!record) return undefined;
  if (record.digest !== hash || record.status === 'ABORTED') return 'DENIED';
  if (candidate && (installationDigest(candidate.files) !== record.installation
    || evidenceDigest(candidate.evidence) !== record.evidence)) return 'DENIED';
  return record.status === 'COMMITTED' && installed(record) ? 'ALREADY_RECORDED' : 'IN_DOUBT';
}

// Historical receipt only. In particular, never resume a writer or grant current access.
export function inspectSyntheticPublication(streamId: string, publicationApprovalId: string, manifestSha256: string): Result {
  try {
    if (!witness || id(streamId) !== witness.pins.streamId) return 'DENIED';
    return lookup(id(publicationApprovalId), digest(manifestSha256)) ?? 'DENIED';
  } catch { return 'DENIED'; }
}

export async function rehearseSyntheticPublication(input: Input, signedPublication: SignedPublication,
  independentTrust: IndependentTrust): Promise<Result> {
  let reservedHere = false;
  try {
    if (!witness) return 'DENIED';
    if (!consistent()) return 'IN_DOUBT';
    const candidate = verifyCandidate(input, signedPublication, independentTrust, witness.pins);
    const { m, manifestSha256, files, evidence } = candidate;
    const existing = lookup(m.publicationApprovalId, manifestSha256, candidate);
    if (existing) return existing;
    const { record, reserved } = reserve(candidate);
    reservedHere = true;

    // Each yield models a separate storage boundary. Reservation precedes the first yield.
    await Promise.resolve();
    const beforeStage = writerCheck(record, reserved);
    if (beforeStage) return beforeStage;
    requireValid(!medium.staging.has(record.fence) && !medium.evidence.has(record.fence));
    medium = { ...medium, staging: new Map(medium.staging).set(record.fence, files),
      evidence: new Map(medium.evidence).set(record.fence, evidence) };

    await Promise.resolve();
    const beforeInstall = writerCheck(record, reserved);
    if (beforeInstall) return beforeInstall;
    const staged = medium.staging.get(record.fence);
    if (!staged || !intact(record, staged) || medium.installations.has(m.releaseId)) {
      finish(record, 'ABORTED');
      return 'DENIED';
    }
    const staging = new Map(medium.staging);
    staging.delete(record.fence);
    medium = { ...medium, staging,
      installations: new Map(medium.installations).set(m.releaseId, { files: staged, fence: record.fence }) };

    await Promise.resolve();
    const beforeCommit = writerCheck(record, reserved);
    if (beforeCommit) return beforeCommit;
    if (!installed(record)) {
      finish(record, 'ABORTED');
      return 'DENIED';
    }
    finish(record, 'COMMITTED');
    if (interruption?.fence === record.fence && interruption.kind === 'lose-response') {
      interruption = undefined;
      return 'IN_DOUBT';
    }
    return 'SYNTHETIC_CURRENT';
  } catch { return reservedHere ? 'IN_DOUBT' : 'DENIED'; }
}

// Fixed ordering fixture for runtimes whose canonical key collation could differ.
const vector = '{"dev":{"canonicalHash":"a","fileSha256":"b"},"expiresAt":"c","holdout":0,"issuerVersion":1,'
  + '"ledgerFileSha256":2,"maxPublications":1,"mode":"synthetic-only","notBefore":"d","pending":3,'
  + '"pendingVersionId":4,"policyVersion":5,"previousCheckpoint":6,"publicationApprovalId":7,"purpose":8,'
  + '"releaseGeneration":9,"releaseId":10,"schema":11,"sealApprovalId":12,"sealedVersionId":13,'
  + '"sealManifestSha256":14,"sealSignatureSha256":15,"streamId":16,"verificationRecordSha256":17}';

type Disturbance = 'stop' | 'lose-response' | 'partial-stage' | 'occupied' | 'damage-installation' | 'missing'
  | 'damage-evidence' | 'rollback' | 'fork' | 'unconfirmed-high-water' | 'lose-witness' | 'revocations-unknown';

// Test authority only. One explicitly provisioned stream for this module's lifetime.
// The registering instance can advance or disrupt the model, never extract data, reset it or install a CURRENT.
export class SyntheticPublicationHarness {
  constructor(registration: Uint8Array) {
    if (witness) return;
    try {
      requireValid(encode(JSON.parse(vector)).equals(Buffer.from(vector)));
      const r = fields(parse(own(registration, 2048)), 'streamId genesis issuerVersion now revocationState '
        + 'sealKey publicationKey finalKey replayKey exportKey');
      const pins = { streamId: id(r.streamId), issuerVersion: id(r.issuerVersion),
        sealKey: digest(r.sealKey), publicationKey: digest(r.publicationKey) };
      requireValid(r.revocationState === 'checked-empty' && pins.streamId.startsWith('synthetic-')
        && new Set([pins.sealKey, pins.publicationKey,
        digest(r.finalKey), digest(r.replayKey), digest(r.exportKey)]).size === 5);
      const journal: Journal = { checkpoint: digest(r.genesis), revision: 0, highWater: 0, fence: 0,
        current: null, records: [], revoked: [] };
      witness = { pins, latest: canonicalSha256(journal), now: utc(r.now), blocked: false };
      medium = { journal, staging: new Map(), installations: new Map(), evidence: new Map() };
      previous = medium;
      operator = this;
    } catch { /* No implicit genesis on invalid provisioning. */ }
  }

  advanceClock(now: string) {
    if (this !== operator || !witness) return;
    try {
      requireValid(utc(now) >= witness.now);
      witness = { ...witness, now };
    } catch { witness.blocked = true; }
  }

  revoke(publicationApprovalId: string) {
    if (this !== operator || !witness || !consistent()) return;
    try {
      const j = medium.journal, approval = id(publicationApprovalId);
      if (!j.revoked.includes(approval)) {
        transition(j, { kind: 'REVOKED', approval }, { revoked: [...j.revoked, approval] });
      }
    } catch { witness.blocked = true; }
  }

  cancel() {
    if (this !== operator || !witness || !consistent()) return;
    const record = active(medium.journal);
    if (record) {
      try { finish(record, 'ABORTED'); interruption = undefined; }
      catch { witness.blocked = true; }
    }
  }

  // Deterministic crash/corruption points, not a caller-supplied scheduler or writer.
  disturb(fault: Disturbance) {
    if (this !== operator || !witness || !consistent()) return;
    const j = medium.journal;
    const record = active(j) ?? j.records.find(r => r.digest === j.current);
    if (fault === 'lose-witness') {
      witness.latest = null;
    } else if (fault === 'revocations-unknown') {
      witness.blocked = true;
    } else if (fault === 'rollback') {
      medium = previous;
    } else if (fault === 'fork' || fault === 'unconfirmed-high-water') {
      medium = { ...medium, journal: fault === 'fork'
        ? { ...j, checkpoint: canonicalSha256(j.checkpoint) } : { ...j, highWater: j.highWater + 1 } };
    } else if (record) {
      const { fence, target: { releaseId } } = record;
      const staged = medium.staging.get(fence), slot = medium.installations.get(releaseId);
      const installations = new Map(medium.installations);
      if ((fault === 'stop' || fault === 'lose-response') && record.status === 'RESERVED') {
        interruption = { fence, kind: fault };
      }
      else if (fault === 'partial-stage' && staged) {
        medium = { ...medium, staging: new Map(medium.staging).set(fence, { ...staged, 'seal.sig': Buffer.alloc(0) }) };
      } else if (fault === 'occupied' && staged && !slot) {
        medium = { ...medium, installations: installations.set(releaseId, { files: staged, fence: 0 }) };
      } else if (fault === 'damage-evidence') {
        const evidence = new Map(medium.evidence);
        evidence.delete(fence);
        medium = { ...medium, evidence };
      } else if (fault === 'missing' && slot) {
        installations.delete(releaseId);
        medium = { ...medium, installations };
      } else if (fault === 'damage-installation' && slot) {
        const files = { ...slot.files, 'holdout/dataset.json': Buffer.alloc(1) };
        medium = { ...medium, installations: installations.set(releaseId, { ...slot, files }) };
      }
    }
  }
}

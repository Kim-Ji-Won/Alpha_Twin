import { createHash, createPublicKey, verify } from 'node:crypto';
import { types } from 'node:util';

import { canonicalJson, canonicalSha256 } from './canonical.js';
import { DENSE_EVAL_LARGE_PROFILE_ID, DENSE_EVAL_SMALL_PROFILE_ID, DenseEvaluationError } from './contracts.js';

export interface SignedReplay {
  readonly manifest: Uint8Array;
  readonly signature: Uint8Array;
}

// Supplied by the independent synthetic harness, never inferred from the replay output.
export interface IndependentReplayTrust {
  readonly repositoryRoot: string;
  readonly privateRoot: string;
  readonly replayPublicKeySpkiDer: Uint8Array;
  readonly expectations: Uint8Array;
  readonly planBytes: Uint8Array;
  readonly inventoryBytes: Uint8Array;
  readonly i3PlanBytes: Uint8Array;
}

export function replayDenied(): DenseEvaluationError {
  const error = new DenseEvaluationError('PRIVATE_HOLDOUT_SYNTHETIC_REPLAY_DENIED');
  error.stack = error.name + ': ' + error.code;
  return error;
}

export function check(ok: unknown): asserts ok { if (!ok) throw replayDenied(); }
export const sha256 = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
export const encode = (v: unknown) => Buffer.from(canonicalJson(v), 'utf8');

// Require ordinary data properties before reading caller input, including non-JSON wrappers.
export function fields(value: unknown, keys: string): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !types.isProxy(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value)));
  const names = keys.split(' ');
  check(Reflect.ownKeys(value).length === names.length && names.every(name => {
    const d = Object.getOwnPropertyDescriptor(value, name);
    return d?.enumerable && Object.hasOwn(d, 'value');
  }));
  return value as Record<string, unknown>;
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const backing = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!;
function own(value: unknown, limit: number): Buffer {
  check(types.isUint8Array(value) && !types.isSharedArrayBuffer(backing.call(value)));
  const n: number = byteLength.call(value);
  check(n > 0 && n <= limit);
  return Buffer.from(new Uint8Array(value).buffer);
}

function parse(bytes: Buffer): unknown {
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  check(encode(data).equals(bytes));
  return data;
}

export function id(value: unknown): string {
  check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value));
  return value;
}
export function digest(value: unknown): string {
  check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  return value;
}
function utc(value: unknown): string {
  check(typeof value === 'string' && value.length === 20
    && new Date(value).toISOString().replace('.000Z', 'Z') === value);
  return value;
}

function binding(value: unknown) {
  const b = fields(value, 'finalApprovalId runId releaseId sealedVersionId releaseGeneration sealApprovalId sealManifestSha256 '
    + 'devFileSha256 devCanonicalHash holdoutFileSha256 holdoutCanonicalHash codeRevision evaluationConfigSha256 '
    + 'planSha256 fixtureSha256 inventorySha256 i3PlanSha256 notBefore expiresAt');
  check(typeof b.codeRevision === 'string' && /^[a-f0-9]{40}$/.test(b.codeRevision));
  check(typeof b.releaseGeneration === 'number' && Number.isSafeInteger(b.releaseGeneration) && b.releaseGeneration > 0);
  const releaseId = id(b.releaseId);
  check(releaseId.startsWith('synthetic-'));
  return {
    finalApprovalId: id(b.finalApprovalId), runId: id(b.runId), releaseId,
    sealedVersionId: id(b.sealedVersionId), releaseGeneration: b.releaseGeneration,
    sealApprovalId: id(b.sealApprovalId), sealManifestSha256: digest(b.sealManifestSha256),
    devFileSha256: digest(b.devFileSha256), devCanonicalHash: digest(b.devCanonicalHash),
    holdoutFileSha256: digest(b.holdoutFileSha256), holdoutCanonicalHash: digest(b.holdoutCanonicalHash),
    codeRevision: b.codeRevision, evaluationConfigSha256: digest(b.evaluationConfigSha256),
    planSha256: digest(b.planSha256), fixtureSha256: digest(b.fixtureSha256),
    inventorySha256: digest(b.inventorySha256), i3PlanSha256: digest(b.i3PlanSha256),
    notBefore: utc(b.notBefore), expiresAt: utc(b.expiresAt),
  };
}

const MiB = 1024 * 1024;

// Pin the audited registry definitions. No search implementation or provider is loaded.
function fixedExecution() {
  const profiles = [
    { profileId: DENSE_EVAL_SMALL_PROFILE_ID, profileFingerprint: '60c39bf8b4889972741080f36cc9b8a88d940ff6d71cb2f57c9149b65c01705c',
      requestedModel: 'text-embedding-3-small', responseModel: 'text-embedding-3-small' },
    { profileId: DENSE_EVAL_LARGE_PROFILE_ID, profileFingerprint: '0e2c13b55fbd30f3eab873a1b23e229c535130218bb52a9e634645fb0e436e9c',
      requestedModel: 'text-embedding-3-large', responseModel: 'text-embedding-3-large' },
  ] as const;
  const topK = 20;
  const config = { schema: 'synthetic-replay-config@1', topK, profiles: profiles.map(p => ({ ...p, dimensions: 1536 })) };
  return { config, profiles };
}

// Verification is synchronous. Only Access may reserve identifiers and open the two test splits.
export function verifyReplayAuthorization(signed: SignedReplay, trust: IndependentReplayTrust, fixtureBytes: Uint8Array) {
  try {
    const s = fields(signed, 'manifest signature');
    const t = fields(trust, 'repositoryRoot privateRoot replayPublicKeySpkiDer expectations planBytes inventoryBytes i3PlanBytes');
    const { repositoryRoot, privateRoot } = t;
    check(typeof repositoryRoot === 'string' && repositoryRoot.length > 0 && repositoryRoot.length <= 4096);
    check(typeof privateRoot === 'string' && privateRoot.length > 0 && privateRoot.length <= 4096);
    const manifest = own(s.manifest, 4096), signature = own(s.signature, 64);
    const der = own(t.replayPublicKeySpkiDer, 256);
    const e = fields(parse(own(t.expectations, 8192)), 'binding manifestSha256 replayKeySha256 sealKeySha256 '
      + 'exportKeySha256 currentGeneration revoked now');
    const b = binding(e.binding), now = utc(e.now);
    check(e.revoked === false && e.currentGeneration === b.releaseGeneration && now >= b.notBefore && now < b.expiresAt);
    check(sha256(der) === digest(e.replayKeySha256)
      && new Set([e.replayKeySha256, digest(e.sealKeySha256), digest(e.exportKeySha256)]).size === 3);
    check(sha256(manifest) === digest(e.manifestSha256) && signature.length === 64);
    const expected = { schema: 'private-holdout-runner-authorization@1', purpose: 'synthetic-rank-replay@1',
      executionMode: 'synthetic-only', maxExecutions: 1, ...b };
    const key = createPublicKey({ format: 'der', type: 'spki', key: der });
    check(manifest.equals(encode(expected)) && key.asymmetricKeyType === 'ed25519'
      && key.export({ format: 'der', type: 'spki' }).equals(der) && verify(null, manifest, key, signature));

    const plan = own(t.planBytes, MiB), inventory = own(t.inventoryBytes, 8 * MiB);
    const responses = own(fixtureBytes, 8 * MiB), i3PlanBytes = own(t.i3PlanBytes, MiB);
    check(sha256(plan) === b.planSha256 && sha256(inventory) === b.inventorySha256
      && sha256(responses) === b.fixtureSha256 && sha256(i3PlanBytes) === b.i3PlanSha256);
    const { config, profiles } = fixedExecution();
    const execution = fields(parse(plan), 'schema mode runId releaseId versionId generation family codeRevision '
      + 'configSha256 devCanonicalHash holdoutCanonicalHash inventorySha256 topK profiles rows');
    const corpus = fields(parse(inventory), 'schema mode releaseId versionId generation documents');
    const fixture = fields(parse(responses), 'schema mode runId releaseId versionId generation planSha256 rows');
    const i3Plan = fields(parse(i3PlanBytes), 'mode state runId releaseId versionId generation family codeRevision '
      + 'configSha256 datasetSha256 artifactSha256 ranksSha256 reproducibilitySha256 fingerprints rows');
    check(execution.schema === 'synthetic-execution-plan@1' && corpus.schema === 'synthetic-pin-inventory@1'
      && fixture.schema === 'synthetic-search-responses@1' && fixture.planSha256 === b.planSha256
      && execution.inventorySha256 === b.inventorySha256 && execution.topK === config.topK && i3Plan.state === 'MEASURED'
      && canonicalSha256(config) === b.evaluationConfigSha256 && canonicalJson(execution.profiles) === canonicalJson(config.profiles)
      && execution.devCanonicalHash === b.devCanonicalHash && execution.holdoutCanonicalHash === b.holdoutCanonicalHash);
    for (const input of [execution, corpus, fixture, i3Plan]) {
      check(input.mode === 'synthetic-only' && input.releaseId === b.releaseId
        && input.versionId === b.sealedVersionId && input.generation === b.releaseGeneration);
    }
    check(fixture.runId === b.runId && id(execution.family) === i3Plan.family);
    for (const p of [execution, i3Plan]) {
      check(p.runId === b.runId && p.codeRevision === b.codeRevision && p.configSha256 === b.evaluationConfigSha256);
    }
    for (const key of ['datasetSha256', 'artifactSha256', 'ranksSha256', 'reproducibilitySha256']) digest(i3Plan[key]);
    return { ...b, now, privateRoot, repositoryRoot, config, profiles,
      plan: execution, inventory: corpus, responses: fixture, i3Plan, i3PlanBytes };
  } catch { throw replayDenied(); }
}

export type ReplayAuthorization = ReturnType<typeof verifyReplayAuthorization>;

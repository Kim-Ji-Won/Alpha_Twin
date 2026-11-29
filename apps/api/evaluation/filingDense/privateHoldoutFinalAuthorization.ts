import { createHash, createPublicKey, verify } from 'node:crypto';

import { canonicalJson } from './canonical.js';
import { DenseEvaluationError } from './contracts.js';

interface Binding {
  readonly finalApprovalId: string;
  readonly runId: string;
  readonly releaseId: string;
  readonly sealedVersionId: string;
  readonly sealApprovalId: string;
  readonly sealManifestSha256: string;
  readonly releaseGeneration: number;
  readonly devFileSha256: string;
  readonly devCanonicalHash: string;
  readonly holdoutFileSha256: string;
  readonly holdoutCanonicalHash: string;
  readonly codeRevision: string;
  readonly evaluationConfigSha256: string;
  readonly notBefore: string;
  readonly expiresAt: string;
}

export interface SyntheticExecutionTrust extends Binding {
  readonly manifestSha256: string;
  readonly finalPublicKeySpkiDer: Uint8Array;
  readonly sealPublicKeySha256: string;
  readonly now: string;
  readonly repositoryRoot: string;
  readonly privateRoot: string;
}

export interface SignedFinalAuthorization {
  readonly manifest: Uint8Array;
  readonly signature: Uint8Array;
}

export function finalEvaluationDenied(): DenseEvaluationError {
  const error = new DenseEvaluationError('PRIVATE_HOLDOUT_FINAL_EVALUATION_DENIED');
  error.stack = error.name + ': ' + error.code;
  return error;
}

function bytes(value: Uint8Array, max: number) {
  if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength > max) throw finalEvaluationDenied();
  return Buffer.from(value);
}

function utc(value: string) {
  if (typeof value !== 'string' || value.length !== 20) throw finalEvaluationDenied();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().replace('.000Z', 'Z') !== value) throw finalEvaluationDenied();
  return ms;
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Verification alone never reserves a run or grants access to a snapshot.
export function verifyFinalAuthorization(input: SignedFinalAuthorization, trust: SyntheticExecutionTrust) {
  try {
    const manifest = bytes(input.manifest, 4096), signature = bytes(input.signature, 64);
    const der = bytes(trust.finalPublicKeySpkiDer, 256);
    const { finalApprovalId, runId, releaseId, sealedVersionId, sealApprovalId, sealManifestSha256,
      releaseGeneration, devFileSha256, devCanonicalHash, holdoutFileSha256, holdoutCanonicalHash,
      codeRevision, evaluationConfigSha256, notBefore, expiresAt, now, manifestSha256, sealPublicKeySha256,
      repositoryRoot, privateRoot } = trust;
    for (const id of [finalApprovalId, runId, releaseId, sealedVersionId, sealApprovalId]) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw finalEvaluationDenied();
    }
    for (const hash of [sealManifestSha256, devFileSha256, devCanonicalHash, holdoutFileSha256,
      holdoutCanonicalHash, evaluationConfigSha256, manifestSha256, sealPublicKeySha256]) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw finalEvaluationDenied();
    }
    const instant = utc(now);
    if (typeof repositoryRoot !== 'string' || typeof privateRoot !== 'string'
      || typeof codeRevision !== 'string' || !/^[a-f0-9]{40}$/.test(codeRevision)
      || !Number.isSafeInteger(releaseGeneration) || releaseGeneration < 1
      || instant < utc(notBefore) || instant >= utc(expiresAt) || sha(manifest) !== manifestSha256
      || signature.length !== 64 || sha(der) === sealPublicKeySha256) throw finalEvaluationDenied();

    // Byte equality to the canonical encoding of strictly typed, independently supplied
    // fields rejects extra/missing/duplicate keys, BOM, invalid UTF-8 and alternate encodings.
    const expected = { schema: 'private-holdout-final-evaluation@1', purpose: 'final-evaluation',
      executionMode: 'synthetic-offline@1', maxExecutions: 1, finalApprovalId, runId, releaseId,
      sealedVersionId, sealApprovalId, sealManifestSha256, releaseGeneration, devFileSha256,
      devCanonicalHash, holdoutFileSha256, holdoutCanonicalHash, codeRevision, evaluationConfigSha256,
      notBefore, expiresAt };
    const key = createPublicKey({ format: 'der', type: 'spki', key: der });
    if (!manifest.equals(Buffer.from(canonicalJson(expected))) || key.asymmetricKeyType !== 'ed25519'
      || !key.export({ format: 'der', type: 'spki' }).equals(der)
      || !verify(null, manifest, key, signature)) throw finalEvaluationDenied();
  } catch {
    throw finalEvaluationDenied();
  }
}

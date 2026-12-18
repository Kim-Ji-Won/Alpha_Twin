import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';

import { DENSE_EVAL_LARGE_PROFILE_ID, DENSE_EVAL_SMALL_PROFILE_ID, DenseEvaluationError, type DenseEvalSplit } from './contracts.js';
import { assertBenchmarkEligible, assessDatasetReadiness, evaluateDatasetCoverage, parseDatasetEnvelope } from './dataset.js';
import { DEFAULT_LIVE_CALL_BUDGET, runBenchmarkPreflight } from './preflight.js';
import { finalEvaluationDenied, verifyFinalAuthorization, type SignedFinalAuthorization,
  type SyntheticExecutionTrust } from './privateHoldoutFinalAuthorization.js';
import { check, replayDenied, verifyReplayAuthorization, type IndependentReplayTrust, type ReplayAuthorization,
  type SignedReplay } from './privateHoldoutSyntheticRunnerAuthorization.js';

interface ApprovedDigest {
  readonly canonicalHash: string;
  readonly fileSha256: string;
}

// Supplied by a separate trusted channel. This module does not authenticate that channel.
export interface PrivateReleaseApproval {
  readonly finalEvaluationAuthorized: boolean;
  readonly privateRoot: string;
  readonly releaseId: string;
  readonly dev: ApprovedDigest;
  readonly holdout: ApprovedDigest;
}

export interface PrivateReleaseRequest {
  readonly repositoryRoot: string;
  readonly privateRoot: string;
  readonly releaseId: string;
}

function denied(): DenseEvaluationError {
  const error = new DenseEvaluationError('PRIVATE_HOLDOUT_ACCESS_DENIED');
  error.stack = error.name + ': ' + error.code;
  return error;
}

function digest(value: ApprovedDigest): ApprovedDigest {
  const { canonicalHash, fileSha256 } = value;
  for (const hash of [canonicalHash, fileSha256]) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw denied();
  }
  return { canonicalHash, fileSha256 };
}

function normalizedAbsolute(path: string): boolean {
  return typeof path === 'string' && isAbsolute(path) && resolve(path) === path && path !== parse(path).root;
}

// Compare filesystem identities as well as canonical paths (case aliases on macOS).
async function directoryChain(path: string, excludeCheckout = false): Promise<string[]> {
  if (!normalizedAbsolute(path) || await realpath(path) !== path) throw denied();
  const chain: string[] = [];
  for (let p = path; ; p = dirname(p)) {
    const st = await lstat(p, { bigint: true });
    if (!st.isDirectory()) throw denied();
    if (excludeCheckout && await lstat(join(p, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    })) throw denied();
    chain.push(st.dev + ':' + st.ino);
    if (p === dirname(p)) return chain;
  }
}

async function readSplit(root: string, id: string, split: DenseEvalSplit, approved: ApprovedDigest) {
  const directory = join(root, id, split);
  const before = await directoryChain(directory, true);
  const sameDirectory = async () =>
    (await directoryChain(directory, true)).every((identity, i) => identity === before[i]);
  const file = join(directory, 'dataset.json');
  const expected = await lstat(file, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || await realpath(file) !== file) throw denied();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino || st.nlink !== 1n
      || st.size <= 0n || st.size > 16n * 1024n * 1024n || !await sameDirectory()) throw denied();
    const bytes = Buffer.alloc(Number(st.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw denied();
      offset += bytesRead;
    }
    const end = await lstat(file, { bigint: true });
    if (end.dev !== st.dev || end.ino !== st.ino || st.ctimeNs !== end.ctimeNs
      || !await sameDirectory()
      || createHash('sha256').update(bytes).digest('hex') !== approved.fileSha256) throw denied();
    const data = parseDatasetEnvelope(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), split);
    if (data.canonicalHash !== approved.canonicalHash) throw denied();
    return data;
  } finally {
    await handle.close();
  }
}

// Callers keep directory permissions stable; only this module owns the parsed envelopes.
async function readVerifiedRelease(request: PrivateReleaseRequest, approval: Omit<PrivateReleaseApproval, 'finalEvaluationAuthorized'>) {
  const { privateRoot, repositoryRoot, releaseId } = request;
  if (privateRoot !== approval.privateRoot
    || typeof releaseId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(releaseId)
    || releaseId !== approval.releaseId) throw denied();
  const devDigest = digest(approval.dev);
  const holdoutDigest = digest(approval.holdout);
  const repo = await directoryChain(repositoryRoot);
  const custody = await directoryChain(privateRoot);
  if (custody.includes(repo[0]!) || repo.includes(custody[0]!)) throw denied();
  const dev = await readSplit(privateRoot, releaseId, 'dev', devDigest);
  const holdout = await readSplit(privateRoot, releaseId, 'holdout', holdoutDigest);
  if (!assessDatasetReadiness(dev, holdout).ready) throw denied();
  const { warnings } = evaluateDatasetCoverage([...dev.payload.entries, ...holdout.payload.entries]);
  return { dev, holdout, summary: { releaseId, devCount: dev.payload.entries.length, holdoutCount: holdout.payload.entries.length,
    devCanonicalHash: dev.canonicalHash, holdoutCanonicalHash: holdout.canonicalHash, coverageWarnings: warnings } };
}

export async function verifyPrivateHoldoutRelease(request: PrivateReleaseRequest, approval: PrivateReleaseApproval) {
  try {
    if (approval.finalEvaluationAuthorized !== true) throw denied();
    return (await readVerifiedRelease(request, approval)).summary;
  } catch {
    throw denied();
  }
}

function freezeSnapshot(value: unknown): void {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
}

function consumeOffline({ dev, holdout, summary }: Awaited<ReturnType<typeof readVerifiedRelease>>) {
  let consumedCount = 0;
  for (const split of [dev, holdout]) {
    for (const entry of split.payload.entries) {
      assertBenchmarkEligible(entry);
      consumedCount++;
    }
  }
  const preflight = runBenchmarkPreflight({ dev, holdout, database: null, liveBudget: DEFAULT_LIVE_CALL_BUDGET,
    registeredProfiles: [], requiredProfileIds: [DENSE_EVAL_SMALL_PROFILE_ID, DENSE_EVAL_LARGE_PROFILE_ID],
    pricingSnapshotProvided: false, benchmarkConfigValid: false, hostMetadataAvailable: false,
    largeCalibrationStatus: 'not_verified', bothProfilesFullScopeReady: false, performanceFixtureCandidateRows: 0 });
  if (preflight.ready) throw finalEvaluationDenied();
  return { releaseId: summary.releaseId, devCount: summary.devCount, holdoutCount: summary.holdoutCount,
    consumedCount, coverageWarnings: summary.coverageWarnings, benchmarkPreflightReady: preflight.ready,
    benchmarkBlockers: preflight.reasons, benchmarkStatus: 'NOT_RUN' as const };
}

// One module instance, no eviction and no retry after I/O failure. Not durable or shared across workers.
const spentApprovals = new Set<string>(), spentRuns = new Set<string>();
const MAX_SYNTHETIC_RUNS = 256;
const reservations = { offline: 0, replay: 0 };

function reserve(route: keyof typeof reservations, approval: string, run: string) {
  if (reservations[route] >= MAX_SYNTHETIC_RUNS || spentApprovals.has(approval) || spentRuns.has(run)) {
    throw finalEvaluationDenied();
  }
  spentApprovals.add(approval);
  spentRuns.add(run);
  reservations[route]++;
}

export async function consumeSyntheticFinalEvaluation(input: SignedFinalAuthorization, trusted: SyntheticExecutionTrust) {
  try {
    const trust = { ...trusted };
    verifyFinalAuthorization(input, trust);
    const { finalApprovalId, runId, releaseId, repositoryRoot, privateRoot } = trust;
    reserve('offline', finalApprovalId, runId);
    const snapshot = await readVerifiedRelease({ releaseId, repositoryRoot, privateRoot }, { releaseId, privateRoot,
      dev: { canonicalHash: trust.devCanonicalHash, fileSha256: trust.devFileSha256 },
      holdout: { canonicalHash: trust.holdoutCanonicalHash, fileSha256: trust.holdoutFileSha256 } });
    freezeSnapshot(snapshot.dev);
    freezeSnapshot(snapshot.holdout);
    return { finalApprovalId, runId, ...consumeOffline(snapshot) };
  } catch {
    throw finalEvaluationDenied();
  }
}

// This exact offline preflight is expected to fail only on operational prerequisites.
const offlineBlockers = [
  'PROFILE_NOT_REGISTERED:' + DENSE_EVAL_SMALL_PROFILE_ID, 'PROFILE_NOT_REGISTERED:' + DENSE_EVAL_LARGE_PROFILE_ID,
  'PRODUCTION_DATABASE_GUARD', 'LIVE_BUDGET_NOT_APPROVED', 'PRICING_SNAPSHOT_MISSING', 'BENCHMARK_CONFIG_INVALID',
  'HOST_METADATA_MISSING', 'LARGE_CALIBRATION_NOT_VERIFIED', 'PROFILE_SCOPE_NOT_READY', 'PERFORMANCE_FIXTURE_BELOW_40K',
];

type Handoff = { auth: ReplayAuthorization; snapshot: Awaited<ReturnType<typeof readVerifiedRelease>> };
const handoffs = new WeakSet<Handoff>();

/** @internal Only the fixed consumer may claim the exact, never returned Access handoff. */
export function claimReplayHandoff(value: unknown): asserts value is Handoff {
  check(handoffs.delete(value as Handoff));
}

export async function rehearseSyntheticRunner(signedReplay: SignedReplay, independentReplayTrust: IndependentReplayTrust,
  fixtureBytes: Uint8Array) {
  try {
    const auth = verifyReplayAuthorization(signedReplay, independentReplayTrust, fixtureBytes);
    const { finalApprovalId, runId, releaseId, repositoryRoot, privateRoot } = auth;
    reserve('replay', finalApprovalId, runId);
    const sandbox = dirname(privateRoot);
    check(/^alpha-twin-i2bs-[A-Za-z0-9]{6}$/.test(basename(sandbox)) && dirname(sandbox) === await realpath(tmpdir())
      && repositoryRoot === join(sandbox, 'repo') && privateRoot === join(sandbox, 'synthetic-only'));
    const snapshot = await readVerifiedRelease({ releaseId, repositoryRoot, privateRoot }, { releaseId, privateRoot,
      dev: { canonicalHash: auth.devCanonicalHash, fileSha256: auth.devFileSha256 },
      holdout: { canonicalHash: auth.holdoutCanonicalHash, fileSha256: auth.holdoutFileSha256 } });
    freezeSnapshot(snapshot);
    const { benchmarkBlockers, benchmarkStatus } = consumeOffline(snapshot);
    check(benchmarkBlockers.length === offlineBlockers.length && offlineBlockers.every(b => benchmarkBlockers.includes(b)));
    const { replaySyntheticResponses } = await import('./privateHoldoutSyntheticRunnerReplay.js');
    const handoff = { auth, snapshot };
    handoffs.add(handoff);
    const candidate = replaySyntheticResponses(handoff);
    return { status: 'SYNTHETIC_VALIDATED' as const, benchmarkStatus, candidate };
  } catch { throw replayDenied(); }
}

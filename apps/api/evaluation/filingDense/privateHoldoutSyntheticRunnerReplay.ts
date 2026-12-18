import type { FilingDenseCandidate } from '../../src/filingIntelligence/dense/retrievalContracts.js';
import { createResultArtifact, serializeResultArtifact } from './artifact.js';
import { canonicalJson, canonicalSha256 } from './canonical.js';
import { compareProfilePair } from './comparison.js';
import {
  DENSE_EVAL_RESULT_SCHEMA,
  type DenseEvalChunkPin, type DenseEvalEntry, type DenseEvalRunRecord,
  type RankedEvidenceCandidate,
} from './contracts.js';
import { canonicalToEvaluationLocator, evaluationToCanonicalLocator } from './evaluationLocator.js';
import { aggregateMetrics, evaluateRankedCandidates } from './metrics.js';
import { parsePendingLocator } from './pendingReview.js';
import { claimReplayHandoff } from './privateHoldoutAccess.js';
import { prepareSyntheticAggregate } from './privateHoldoutSyntheticAggregateExport.js';
import { check, digest, encode, fields, id, sha256, type ReplayAuthorization } from './privateHoldoutSyntheticRunnerAuthorization.js';

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function list(value: unknown, min: number, max = min): unknown[] {
  check(Array.isArray(value) && value.length >= min && value.length <= max);
  return value;
}
function text(value: unknown, max = 128): string {
  check(typeof value === 'string' && value.length <= max && value.trim().length > 0);
  return value;
}
function decimal(value: unknown, pattern = /^[1-9]\d{0,18}$/): string {
  check(typeof value === 'string' && pattern.test(value));
  return value;
}
function unique(values: readonly string[]) { check(new Set(values).size === values.length); }

function inventoryDocument(raw: unknown, profiles: ReplayAuthorization['profiles']) {
  const doc = fields(raw, 'documentId receiptNumber representationFingerprint chunkSchemaVersion company generations chunks');
  const company = fields(doc.company, 'corpCode symbol');
  const owner = { corpCode: decimal(company.corpCode, /^\d{8}$/), symbol: decimal(company.symbol, /^\d{6}$/) };
  const documentId = decimal(doc.documentId), receiptNumber = decimal(doc.receiptNumber, /^\d{14}$/);
  const representationFingerprint = digest(doc.representationFingerprint);
  const document = { documentId, receiptNumber, representationFingerprint, chunkSchemaVersion: text(doc.chunkSchemaVersion) };
  const chunks = list(doc.chunks, 1, 4096).map((item, ordinal) => {
    const row = fields(item, 'chunkRowId ordinal pin');
    const p = fields(row.pin, 'provider corpCode symbol receiptNumber documentId chunkId contentHash '
      + 'representationFingerprint parserVersion chunkerVersion schemaVersion sectionPath locator');
    check(row.ordinal === ordinal && p.provider === 'opendart-fss' && p.corpCode === owner.corpCode
      && p.symbol === owner.symbol && p.documentId === documentId && p.receiptNumber === receiptNumber
      && p.representationFingerprint === representationFingerprint && p.schemaVersion === document.chunkSchemaVersion);
    const locator = parsePendingLocator(p.locator);
    const scalar = canonicalToEvaluationLocator(locator);
    check(same(evaluationToCanonicalLocator(scalar), p.locator));
    const common = { provider: 'opendart-fss' as const, ...owner, documentId, receiptNumber,
      chunkId: text(p.chunkId, 256), contentHash: digest(p.contentHash), parserVersion: text(p.parserVersion),
      chunkerVersion: text(p.chunkerVersion), sectionPath: list(p.sectionPath, 1, 16).map(x => text(x, 200)) };
    const pin: DenseEvalChunkPin = { ...common, schemaVersion: text(p.schemaVersion), representationFingerprint, locator: scalar };
    return { pin, candidate: { ...common, chunkRowId: decimal(row.chunkRowId), ordinal, locator } };
  });
  unique(chunks.map(c => c.pin.chunkId));
  const generations = list(doc.generations, 2).map((raw, i) => {
    const g = fields(raw, 'profileId documentId generationId generationFingerprint representationFingerprint '
      + 'inputManifestFingerprint expectedVectorCount');
    check(g.profileId === profiles[i]!.profileId && g.documentId === documentId
      && g.representationFingerprint === representationFingerprint && g.expectedVectorCount === chunks.length);
    return { profileId: g.profileId, documentId, generationId: decimal(g.generationId),
      generationFingerprint: digest(g.generationFingerprint), representationFingerprint,
      inputManifestFingerprint: digest(g.inputManifestFingerprint), expectedVectorCount: chunks.length };
  });
  return { document, owner, generations, chunks };
}

function verifyPlan(auth: ReplayAuthorization, entries: readonly DenseEvalEntry[]) {
  const { profiles } = auth;
  const corpus = list(auth.inventory.documents, 1, 400).map(raw => inventoryDocument(raw, profiles));
  unique(corpus.map(d => d.document.documentId));
  unique(corpus.map(d => d.document.receiptNumber));
  unique(corpus.flatMap(d => d.generations.map(g => g.generationId)));
  unique(corpus.flatMap(d => d.chunks.map(c => c.candidate.chunkRowId)));
  const plans = list(auth.plan.rows, 20);
  const rows = entries.map((entry, i) => {
    const plan = fields(plans[i], 'queryId memberId entryDigest company scopeFingerprint documents generationsByProfile');
    const { queryId, company } = entry;
    const docs = corpus.filter(d => same(d.owner, company));
    check(docs.length > 0 && docs.length <= 20);
    const documents = docs.map(d => d.document);
    const scopeFingerprint = canonicalSha256({ schema: 'synthetic-company-scope@1', company, documents });
    const generationsByProfile = profiles.map((_, j) => docs.map(d => d.generations[j]!));
    const entryDigest = canonicalSha256(entry), memberId = id(plan.memberId);
    check(same(plan, { queryId, memberId, entryDigest, company, scopeFingerprint, documents, generationsByProfile }));

    // Validate every acceptable pin before replay, including chunks that never appear in top K.
    for (const group of entry.evidenceGroups) for (const pin of group.acceptableChunks) {
      const doc = docs.find(d => d.document.documentId === pin.documentId);
      const found = doc?.chunks.find(c => c.pin.chunkId === pin.chunkId);
      check(found && same(found.pin, pin));
    }
    const projected = documents.map(({ documentId, representationFingerprint }) => ({ documentId, representationFingerprint }));
    return { entry, docs, entryDigest, documents, generationsByProfile,
      projection: { queryId, memberId, scopeFingerprint, documents: projected } };
  });
  unique(rows.map(row => row.projection.memberId));
  check(corpus.every(doc => rows.some(row => row.docs.includes(doc))) && same(auth.i3Plan.rows, rows.map(r => r.projection)));
  return rows;
}
type PlannedRow = ReturnType<typeof verifyPlan>[number];

// Responses are a text-free projection. Only the independent inventory supplies the missing pin fields.
type ResponseCandidate = Omit<FilingDenseCandidate, 'sourceText' | 'retrievalText' | 'locator'>;
function replayRow(value: unknown, row: PlannedRow, profileIndex: number, config: ReplayAuthorization['config']) {
  const { topK } = config;
  const { entry, projection, entryDigest, documents } = row;
  const { queryId, company } = entry;
  const profile = config.profiles[profileIndex]!, generations = row.generationsByProfile[profileIndex]!;
  const { candidates: raw, ...header } = fields(value,
    'queryId entryDigest company profile topK scopeFingerprint documents generations status candidates');
  check(same(header, { queryId, entryDigest, company, profile, topK, scopeFingerprint: projection.scopeFingerprint,
    documents, generations, status: 'matched' }));
  const count = Math.min(topK, generations.reduce((n, g) => n + g.expectedVectorCount, 0));
  let last: ResponseCandidate | undefined;
  const candidates = list(raw, count).map((item, index): RankedEvidenceCandidate => {
    const c = fields(item, 'documentId chunkRowId chunkId generationId generationFingerprint provider receiptNumber '
      + 'corpCode symbol sectionPath ordinal locator contentHash parserVersion chunkerVersion denseProfileId denseRank denseSimilarity');
    const j = documents.findIndex(d => d.documentId === c.documentId);
    const hit = row.docs[j]?.chunks.find(chunk => chunk.candidate.chunkRowId === c.chunkRowId);
    const denseSimilarity = c.denseSimilarity;
    check(hit && typeof denseSimilarity === 'number' && Number.isFinite(denseSimilarity) && Math.abs(denseSimilarity) <= 1);
    const { generationId, generationFingerprint } = generations[j]!;
    const expected = { ...hit.candidate, denseProfileId: profile.profileId, generationId, generationFingerprint,
      denseRank: index + 1, denseSimilarity } satisfies ResponseCandidate;
    check(same(item, expected));
    if (last) {
      check(denseSimilarity <= last.denseSimilarity);
      if (last.denseSimilarity === denseSimilarity) {
        check(BigInt(last.documentId) < BigInt(expected.documentId)
          || last.documentId === expected.documentId && last.ordinal < expected.ordinal);
      }
    }
    last = expected;
    return { rank: expected.denseRank, modality: 'dense', chunk: hit.pin };
  });
  const { profileId, profileFingerprint } = profile;
  const run: DenseEvalRunRecord = { queryId, company, split: entry.split, categories: entry.categories, profileId,
    profileFingerprint, topK, scopeFingerprint: projection.scopeFingerprint, documents: projection.documents,
    status: 'valid', metrics: evaluateRankedCandidates(entry, candidates, topK) };
  return { run, trace: { queryId, profileId, candidates } };
}

type Key = { queryId: string; profileId: string };
const key = ({ queryId, profileId }: Key) => queryId + ':' + profileId;

// Internal fixed consumer. The only value returned to Access is an unexported I3 candidate handle.
export function replaySyntheticResponses(handoff: unknown) {
  claimReplayHandoff(handoff);
  const { auth, snapshot: { dev, holdout } } = handoff;
  const { profiles, config } = auth;
  check(Object.isFrozen(dev) && Object.isFrozen(holdout) && dev.canonicalHash === auth.devCanonicalHash
    && holdout.canonicalHash === auth.holdoutCanonicalHash && dev.payload.split === 'dev' && dev.payload.entries.length === 40);
  const { entries } = holdout.payload;
  check(holdout.payload.split === 'holdout' && entries.length === 20 && entries.every(e => e.review.status === 'sealed'));
  const keys = entries.flatMap(e => profiles.map(p => key({ queryId: e.queryId, profileId: p.profileId })));
  unique(keys);
  const plan = verifyPlan(auth, entries);
  const responses = list(auth.responses.rows, 40);
  const results = plan.flatMap((row, i) => profiles.map((_, j) => replayRow(responses[2 * i + j], row, j, config)));
  const runs = results.map(r => r.run), traces = results.map(r => r.trace);
  check(same(runs.map(key), keys) && same(traces.map(key), keys) && runs.every(r => r.status === 'valid' && r.metrics));
  for (let i = 0; i < 40; i += 2) check(compareProfilePair(runs[i]!, runs[i + 1]!).status === 'valid');
  for (const profile of profiles) {
    const stats = aggregateMetrics(runs.filter(r => r.profileId === profile.profileId));
    check(stats.sampleCount === 20 && stats.validCount === 20 && stats.invalidCount === 0);
  }

  const { runId, releaseId, sealedVersionId: versionId, releaseGeneration: generation, i3Plan } = auth;
  const dataset = encode(holdout);
  const ranks = encode({ schema: 'synthetic-ranks@1', runId, releaseId, versionId, generation, rows: traces });
  // Fixed synthetic placeholders, not observations of a live host, price or database.
  const reproducibility = { gitSha: auth.codeRevision, datasetVersion: versionId, devDatasetHash: dev.canonicalHash,
    holdoutDatasetHash: holdout.canonicalHash, benchmarkConfigVersion: config.schema, benchmarkConfigHash: auth.evaluationConfigSha256,
    profiles, postgresqlVersion: 'NOT_RUN', pgvectorVersion: 'NOT_RUN', pricingSnapshotId: 'NOT_RUN',
    host: { os: 'synthetic', architecture: 'synthetic', cpuModel: 'synthetic', cpuCount: 1, memoryBytes: '1' },
    startedAt: auth.now, completedAt: auth.now };
  const artifact = Buffer.from(serializeResultArtifact(createResultArtifact({ schemaVersion: DENSE_EVAL_RESULT_SCHEMA,
    reproducibility, runs, failures: [], decision: 'INCONCLUSIVE' })));
  check(i3Plan.datasetSha256 === sha256(dataset) && i3Plan.artifactSha256 === sha256(artifact)
    && i3Plan.ranksSha256 === sha256(ranks) && i3Plan.reproducibilitySha256 === canonicalSha256(reproducibility)
    && same(i3Plan.fingerprints, profiles.map(p => p.profileFingerprint)));
  const prepared = prepareSyntheticAggregate({ dataset, artifact, ranks }, auth.i3PlanBytes);
  check(prepared.status === 'PRIVATE_CANDIDATE');
  return prepared.ref;
}

import * as FileSystem from 'expo-file-system/legacy';
import type { VerseAudioConflictStatus } from '../types/api/verseAudio';
import type {
  DraftAudioCoverage,
  DraftDownloadRole,
} from '../types/draftDownload/types';
import { ensureDownloadsDir, fileExists } from './downloadStorage';
import {
  canEnrichDraftAudioCoverage,
  normalizePersistedCoverage,
} from './draftAudioCoverage';

export type DraftDownloadManifestUnit = {
  bibleTextId: number;
  verseNumber: number;
  conflictStatus: VerseAudioConflictStatus;
  activeTakeId: number;
  contentHash: string;
  resourceId: string;
  /** Exact active-take coverage; null for older manifests / payloads. */
  coverage: DraftAudioCoverage | null;
};

export type DraftDownloadManifest = {
  chapterAssignmentId: number;
  projectId: number;
  userId: number;
  role: DraftDownloadRole;
  projectUnitId: number;
  bibleId: number;
  bookId: number;
  bookCode: string;
  chapterNumber: number;
  units: DraftDownloadManifestUnit[];
  /** Bumped on stage-exit purge so async writers must not recreate cache. */
  purgeGeneration: number;
  /** When true, in-flight continuations must no-op. */
  purged: boolean;
  /** Observer scripture snapshot failure — retryable via the same chip tap. */
  sourceScriptureError?: string;
  /** New downloads require one fresh chapter listing before publishing ready. */
  audioValidationId?: string;
  audioValidation?: 'pending' | 'confirmed' | 'stale';
  /** Set once a confirmed manifest has completed its bounded coverage check. */
  coverageEnrichmentChecked?: boolean;
};

export type DraftManifestIdentity = {
  projectId: number;
  userId: number;
  chapterAssignmentId: number;
  role: DraftDownloadRole;
};

function manifestPath(identity: DraftManifestIdentity): string {
  const root = FileSystem.documentDirectory;
  if (!root) {
    throw new Error('FileSystem.documentDirectory is unavailable');
  }
  return `${root}downloads/${identity.projectId}/draft-manifest-u${identity.userId}-a${identity.chapterAssignmentId}-${identity.role}.json`;
}

function matchesIdentity(
  manifest: DraftDownloadManifest,
  identity: DraftManifestIdentity,
): boolean {
  return (
    manifest.projectId === identity.projectId &&
    manifest.userId === identity.userId &&
    manifest.chapterAssignmentId === identity.chapterAssignmentId &&
    manifest.role === identity.role
  );
}

// Serialize writers of the same manifest so late scripture/freshness work
// cannot overwrite a newer start or recreate a purged session.
const manifestWrites = new Map<string, Promise<unknown>>();
const draftPublications = new Map<string, Promise<unknown>>();

/** Keep start's queue publication and stage-exit cleanup in one order. */
export async function runDraftDownloadPublication<T>(
  identity: DraftManifestIdentity,
  task: () => Promise<T>,
): Promise<T> {
  // Audio/text queue rows are shared by roles even though manifest files are not.
  const key = `${identity.projectId}:${identity.userId}:${identity.chapterAssignmentId}`;
  const previous = draftPublications.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  draftPublications.set(key, run);
  try {
    return await run;
  } finally {
    if (draftPublications.get(key) === run) draftPublications.delete(key);
  }
}

async function serializeManifestWrite<T>(
  identity: DraftManifestIdentity,
  task: (path: string) => Promise<T>,
): Promise<T> {
  const path = manifestPath(identity);
  const previousWrite = manifestWrites.get(path) ?? Promise.resolve();
  const write = previousWrite.catch(() => undefined).then(() => task(path));
  manifestWrites.set(path, write);
  try {
    return await write;
  } finally {
    if (manifestWrites.get(path) === write) manifestWrites.delete(path);
  }
}

function normalizeManifestUnits(
  units: DraftDownloadManifestUnit[],
): DraftDownloadManifestUnit[] {
  return units.map(unit => ({
    ...unit,
    coverage: normalizePersistedCoverage(unit.coverage),
  }));
}

function sameUnitIdentity(
  left: DraftDownloadManifestUnit,
  right: DraftDownloadManifestUnit,
): boolean {
  return (
    left.bibleTextId === right.bibleTextId &&
    left.verseNumber === right.verseNumber &&
    left.activeTakeId === right.activeTakeId &&
    left.contentHash === right.contentHash &&
    left.conflictStatus === right.conflictStatus &&
    left.resourceId === right.resourceId
  );
}

function matchesImmutableManifestIdentity(
  current: DraftDownloadManifest,
  expected: DraftDownloadManifest,
): boolean {
  if (
    !matchesIdentity(current, expected) ||
    current.projectUnitId !== expected.projectUnitId ||
    current.bibleId !== expected.bibleId ||
    current.bookId !== expected.bookId ||
    current.bookCode !== expected.bookCode ||
    current.chapterNumber !== expected.chapterNumber ||
    current.purgeGeneration !== expected.purgeGeneration ||
    current.audioValidationId !== expected.audioValidationId ||
    current.units.length !== expected.units.length
  ) {
    return false;
  }
  for (let i = 0; i < current.units.length; i += 1) {
    if (!sameUnitIdentity(current.units[i], expected.units[i])) {
      return false;
    }
  }
  return true;
}

function mergeEnrichedUnits(
  currentUnits: DraftDownloadManifestUnit[],
  incomingUnits: DraftDownloadManifestUnit[],
): DraftDownloadManifestUnit[] | null {
  if (currentUnits.length !== incomingUnits.length) {
    return null;
  }
  const merged: DraftDownloadManifestUnit[] = [];
  for (let i = 0; i < currentUnits.length; i += 1) {
    const currentUnit = currentUnits[i];
    const incomingUnit = incomingUnits[i];
    if (!sameUnitIdentity(currentUnit, incomingUnit)) {
      return null;
    }
    const normalizedIncoming = normalizePersistedCoverage(
      incomingUnit.coverage,
    );
    merged.push(
      canEnrichDraftAudioCoverage(currentUnit.coverage, normalizedIncoming)
        ? { ...currentUnit, coverage: normalizedIncoming }
        : currentUnit,
    );
  }
  return merged;
}

export type DraftDownloadValidationSettlement =
  | {
      status: 'confirmed';
      units?: DraftDownloadManifestUnit[];
    }
  | {
      status: 'stale';
    };

/**
 * Explicit metadata-only publication for the one bounded coverage enrichment
 * pass on an already-confirmed manifest. Starts from the latest on-disk
 * manifest so concurrent fields (e.g. sourceScriptureError set/clear) are
 * preserved, rejects replaced/mismatched immutable identity before recording
 * completion, and ignores late duplicates.
 */
export async function enrichConfirmedDraftDownloadManifest(
  expected: DraftDownloadManifest,
  enrichedUnits: DraftDownloadManifestUnit[] | null,
  options?: { shouldWrite?: () => boolean },
): Promise<string | null> {
  return serializeManifestWrite(expected, async path => {
    const current = await readDraftDownloadManifest(expected);
    if (
      !current ||
      current.purged ||
      current.audioValidation !== 'confirmed' ||
      current.coverageEnrichmentChecked ||
      !matchesImmutableManifestIdentity(current, expected)
    ) {
      return null;
    }

    let nextUnits = current.units;
    if (enrichedUnits !== null) {
      const merged = mergeEnrichedUnits(current.units, enrichedUnits);
      if (merged === null) {
        return null;
      }
      nextUnits = merged;
    }

    const next: DraftDownloadManifest = {
      ...current,
      units: nextUnits,
      coverageEnrichmentChecked: true,
    };
    await ensureDownloadsDir(next.projectId);
    if (options?.shouldWrite && !options.shouldWrite()) return null;
    await FileSystem.writeAsStringAsync(path, JSON.stringify(next));
    return path;
  });
}

/**
 * Explicit metadata-only settlement for a pending/legacy validation check.
 * Starts from the latest on-disk manifest so concurrent scripture/retry state
 * is preserved rather than overwritten by a stale pre-fetch snapshot.
 */
export async function settleDraftDownloadValidation(
  expected: DraftDownloadManifest,
  settlement: DraftDownloadValidationSettlement,
  options?: { shouldWrite?: () => boolean },
): Promise<string | null> {
  return serializeManifestWrite(expected, async path => {
    const current = await readDraftDownloadManifest(expected);
    if (
      !current ||
      current.purged ||
      !matchesImmutableManifestIdentity(current, expected)
    ) {
      return null;
    }
    if (current.audioValidation && current.audioValidation !== 'pending') {
      return null;
    }

    let nextUnits = current.units;
    if (settlement.status === 'confirmed' && settlement.units !== undefined) {
      const merged = mergeEnrichedUnits(current.units, settlement.units);
      if (merged === null) {
        return null;
      }
      nextUnits = merged;
    }

    const next: DraftDownloadManifest = {
      ...current,
      units: nextUnits,
      audioValidation: settlement.status,
      ...(settlement.status === 'confirmed'
        ? { coverageEnrichmentChecked: true }
        : {}),
    };
    await ensureDownloadsDir(next.projectId);
    if (options?.shouldWrite && !options.shouldWrite()) return null;
    await FileSystem.writeAsStringAsync(path, JSON.stringify(next));
    return path;
  });
}

export async function writeDraftDownloadManifest(
  manifest: DraftDownloadManifest,
  options?: { newSession?: boolean; shouldWrite?: () => boolean },
): Promise<string | null> {
  return serializeManifestWrite(manifest, async path => {
    let next: DraftDownloadManifest = {
      ...manifest,
      units: normalizeManifestUnits(manifest.units ?? []),
    };
    const current = await readDraftDownloadManifest(next);
    if (options?.newSession && current) {
      if (!next.purged && current.purgeGeneration !== next.purgeGeneration) {
        return null;
      }
      if (next.purged) {
        next = {
          ...next,
          purgeGeneration: Math.max(
            next.purgeGeneration,
            current.purgeGeneration + 1,
          ),
        };
      }
    }
    if (!options?.newSession && current) {
      if (
        current.purgeGeneration !== next.purgeGeneration ||
        current.audioValidationId !== next.audioValidationId ||
        (current.purged && !next.purged)
      ) {
        return null;
      }
      // A general writer that read earlier state must not restore pending
      // validation, erase settled/enriched coverage, or smuggle enrichment
      // through an ordinary manifest write.
      if (current.audioValidation && current.audioValidation !== 'pending') {
        next = {
          ...next,
          audioValidation: current.audioValidation,
          units: current.units,
          coverageEnrichmentChecked: current.coverageEnrichmentChecked,
        };
      }
    }
    await ensureDownloadsDir(next.projectId);
    if (options?.shouldWrite && !options.shouldWrite()) return null;
    await FileSystem.writeAsStringAsync(path, JSON.stringify(next));
    return path;
  });
}

/**
 * Read + validate identity. Returns null when missing or identity mismatch
 * (prevents another account/request from consuming stale bytes).
 */
export async function readDraftDownloadManifest(
  identity: DraftManifestIdentity,
): Promise<DraftDownloadManifest | null> {
  try {
    const path = manifestPath(identity);
    if (!(await fileExists(path))) return null;
    const raw = await FileSystem.readAsStringAsync(path);
    const parsed = JSON.parse(raw) as DraftDownloadManifest;
    if (!matchesIdentity(parsed, identity)) {
      return null;
    }
    // Pre-#784 on-disk units omit coverage; malformed/reversed coverage stays null.
    return {
      ...parsed,
      units: (parsed.units ?? []).map(unit => ({
        ...unit,
        coverage: normalizePersistedCoverage(unit.coverage),
      })),
    };
  } catch {
    return null;
  }
}

export async function deleteDraftDownloadManifest(
  identity: DraftManifestIdentity,
): Promise<void> {
  const path = manifestPath(identity);
  await FileSystem.deleteAsync(path, { idempotent: true });
}

/** Write a purged tombstone so async scripture/audio writers stop. */
export async function writeDraftDownloadPurgeTombstone(
  identity: DraftManifestIdentity,
  previous: DraftDownloadManifest | null,
): Promise<void> {
  const tombstone: DraftDownloadManifest = {
    chapterAssignmentId: identity.chapterAssignmentId,
    projectId: identity.projectId,
    userId: identity.userId,
    role: identity.role,
    projectUnitId: previous?.projectUnitId ?? 0,
    bibleId: previous?.bibleId ?? 0,
    bookId: previous?.bookId ?? 0,
    bookCode: previous?.bookCode ?? '',
    chapterNumber: previous?.chapterNumber ?? 0,
    units: [],
    purgeGeneration: (previous?.purgeGeneration ?? 0) + 1,
    purged: true,
  };
  await writeDraftDownloadManifest(tombstone, { newSession: true });
}

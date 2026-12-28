import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { ArrowLeft, UndoBold } from '../../../components/ui/icons';
import { LoadingSpinner } from '../../../components/ui/LoadingSpinner';
import { RoundButton } from '../../../components/ui/RoundButton';
import { usePassage } from '../../../hooks/usePassage';
import { useDraftingUploadHold } from '../../../hooks/useDraftingUploadHold';
import { useHeaderSync } from '../../../hooks/useHeaderSync';
import { useRecordCaptureLeaveGuard } from '../../../hooks/useRecordCaptureLeaveGuard';
import { hrefs } from '../../../navigation/hrefs';
import { readPassageRecovery } from '../../../navigation/passageRecovery';
import {
  parseOptionalNumber,
  parseOptionalString,
  parseRequiredNumber,
  parseRequiredString,
} from '../../../navigation/routeParams';
import { useThemedStyles } from '../../../theme/useTheme';
import { parseUserId } from '../../../utils/parseUserId';
import { Sheet } from './passage/Sheet';

/**
 * Next passage page: a dark hero with the script, Listen and Record, and the
 * takes, which grows into the full player. The title opens a sheet linking up
 * to the book page, Send, everyone's takes and Translation Questions.
 * Resources sit on the page. Listen plays this chapter's source audio here.
 * The FIA listening steps are hidden until their audio exists (Q11).
 */
export default function PassageScreen() {
  const router = useRouter();
  const raw = useLocalSearchParams<{
    chapterId?: string;
    anchorVerse?: string;
    projectId?: string;
    projectUnitId?: string;
    chapterName?: string;
    projectName?: string;
    milestoneName?: string;
    language?: string;
    from?: string;
    verse?: string;
    recoverSessionKey?: string;
    recoverVerse?: string;
  }>();
  const chapterId = parseRequiredNumber(raw.chapterId, 'chapterId');
  const routeAnchorVerse = parseRequiredNumber(raw.anchorVerse, 'anchorVerse');
  const projectId = parseOptionalNumber(raw.projectId);
  const projectUnitId = parseRequiredNumber(raw.projectUnitId, 'projectUnitId');
  const chapterName = parseRequiredString(raw.chapterName, 'chapterName');
  // Labels only. A chapter whose project rows lack them still opens (#914).
  const projectName = parseOptionalString(raw.projectName) ?? '';
  const milestoneName = parseOptionalString(raw.milestoneName) ?? '';
  const language = parseOptionalString(raw.language) ?? '';
  const fromBook = parseOptionalString(raw.from) === 'book';
  const userId = parseUserId();
  // Read once: finishing the take clears the marker, and the page keeps the
  // unit it was recovered in rather than switching under the saved take.
  const [recovery] = useState(() =>
    readPassageRecovery(
      {
        chapterId,
        sessionKey: parseOptionalString(raw.recoverSessionKey),
        verse: parseOptionalNumber(raw.recoverVerse),
      },
      userId,
    ),
  );
  const openVerse = recovery?.verse ?? parseOptionalNumber(raw.verse);
  // Pericope swipe updates this without stacking passage routes (#884).
  const [activeAnchorVerse, setActiveAnchorVerse] = useState(routeAnchorVerse);
  useEffect(() => {
    setActiveAnchorVerse(routeAnchorVerse);
  }, [routeAnchorVerse]);
  const onPericopeAnchorChange = useCallback(
    (anchor: number) => {
      setActiveAnchorVerse(anchor);
      router.setParams({ anchorVerse: String(anchor) });
    },
    [router],
  );
  const { onCaptureActiveChange, onRegisterCaptureControls, guardAction } =
    useRecordCaptureLeaveGuard();
  useDraftingUploadHold();
  const { passage, turning, download, downloadState, reload } = usePassage(
    chapterId,
    activeAnchorVerse,
    projectUnitId,
    recovery?.unit,
  );
  const sync = useHeaderSync({ guard: guardAction });
  const { refresh: refreshSyncStatus } = sync;
  const downloadBusy = useRef(false);
  useEffect(() => {
    if (downloadState === 'downloading') {
      downloadBusy.current = true;
      return;
    }
    if (!downloadBusy.current) return;
    downloadBusy.current = false;
    refreshSyncStatus();
  }, [downloadState, refreshSyncStatus]);
  const styles = useThemedStyles(t => ({
    screen: { flex: 1, backgroundColor: t.roles.bgDefault },
    centered: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: t.spacing.lg,
    },
    message: { ...t.type.body, color: t.roles.fgPrimary },
  }));

  // From the book page, its copy is already underneath; don't stack another.
  // Without a project there's no book page to open.
  const openBook = useCallback(() => {
    guardAction(() => {
      if (fromBook || projectId === undefined) {
        router.back();
        return;
      }
      router.push(
        hrefs.chapters({
          projectId,
          projectUnitId,
          projectName,
          milestoneName,
          language,
          focusChapterId: chapterId,
        }),
      );
    });
  }, [
    router,
    fromBook,
    projectId,
    projectUnitId,
    projectName,
    milestoneName,
    language,
    chapterId,
    guardAction,
  ]);

  if (passage.status === 'loading') {
    return (
      <View style={styles.screen}>
        <LoadingSpinner />
      </View>
    );
  }
  if (passage.status === 'error') {
    return (
      <View style={[styles.screen, styles.centered]}>
        <Text style={styles.message}>This couldn't be loaded.</Text>
        <RoundButton
          variant="flat"
          icon={UndoBold}
          label="Retry"
          accessibilityLabel="Retry"
          onPress={reload}
          testID="passage-error-retry"
        />
        <RoundButton
          variant="flat"
          icon={ArrowLeft}
          label="Go back"
          accessibilityLabel="Go back"
          onPress={() => router.back()}
          testID="passage-error-back"
        />
      </View>
    );
  }
  if (passage.status === 'missing') {
    return (
      <View style={[styles.screen, styles.centered]}>
        <Text style={styles.message}>This couldn't be found.</Text>
        <RoundButton
          variant="flat"
          icon={ArrowLeft}
          label="Go back"
          accessibilityLabel="Go back"
          onPress={() => router.back()}
          testID="passage-missing-back"
        />
      </View>
    );
  }
  return (
    <View style={styles.screen}>
      <Sheet
        passage={passage}
        turning={turning}
        userId={userId}
        onReload={reload}
        chapterName={chapterName}
        milestoneName={milestoneName}
        anchorVerse={activeAnchorVerse}
        openVerse={openVerse}
        recovery={recovery}
        onBack={() => guardAction(() => router.back())}
        onOpenBook={openBook}
        sync={sync}
        onCaptureActiveChange={onCaptureActiveChange}
        onRegisterCaptureControls={onRegisterCaptureControls}
        onDownload={download}
        downloadState={downloadState}
        onPericopeAnchorChange={onPericopeAnchorChange}
      />
    </View>
  );
}

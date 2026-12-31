import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  FlatList,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { INACTIVE_SIZE } from '../../../../components/ui/PageDots';
import { BUTTON_SIZE } from '../../../../components/ui/RoundButton';
import type { ChapterPericopeSteps } from '../../../../hooks/useChapterPericopeSteps';
import { useTheme, useThemedStyles } from '../../../../theme/useTheme';
import type { BibleUnit } from '../../../../utils/bibleTabUnits';
import { useScriptMetrics } from './scriptMetrics';

/** Past this many units the dots don't fit a phone, so a count stands in. */
const MAX_DOTS = 12;

/**
 * Open player in pericope mode: swipe between pericopes in the chapter (#884).
 * Only the current unit has loaded script text; neighbors show title until
 * `steps.go` reloads the passage.
 */
export function PericopePages({
  steps,
  script,
  hasMoreNotes,
}: {
  steps: ChapterPericopeSteps;
  /** The same interactive script shown on the passage hero. */
  script: React.ReactElement | null;
  hasMoreNotes: boolean;
}) {
  const reduceMotion = useReducedMotion();
  const { fadeLarge } = useScriptMetrics();
  const theme = useTheme();
  const styles = useThemedStyles(t => ({
    pages: { flex: 1 },
    top: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: t.spacing.sm,
      paddingBottom: t.spacing.md,
    },
    dot: {
      width: INACTIVE_SIZE,
      height: INACTIVE_SIZE,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgInactive,
    },
    activeDot: {
      width: INACTIVE_SIZE * 2,
      height: INACTIVE_SIZE,
      borderRadius: t.radius.full,
      backgroundColor: t.roles.fgPrimary,
    },
    count: { ...t.type.meta, color: t.roles.fgSecondary },
    title: { ...t.type.label, color: t.roles.fgPrimary, flexShrink: 1 },
    placeholder: { ...t.type.body, color: t.roles.fgSecondary },
  }));
  const [width, setWidth] = useState(0);
  const listRef = useRef<FlatList<BibleUnit>>(null);
  const index = Math.min(steps.index, Math.max(0, steps.units.length - 1));
  const count = steps.units.length;
  const shown = useRef(index);
  const laidOut = useRef(width);
  useEffect(() => {
    if (width === 0) return;
    const resized = laidOut.current !== width;
    laidOut.current = width;
    if (!resized && shown.current === index) return;
    shown.current = index;
    listRef.current?.scrollToIndex({
      index,
      animated: !resized && !reduceMotion,
    });
  }, [index, width, reduceMotion]);

  const turnable = !steps.locked;
  const unit = steps.units[index];
  const title = unit?.title ?? '';

  return (
    <View
      style={styles.pages}
      onLayout={e => setWidth(e.nativeEvent.layout.width)}
      testID="passage-pericope-pages"
    >
      <View
        style={styles.top}
        accessible
        accessibilityRole={turnable ? 'adjustable' : undefined}
        accessibilityLabel={`${title}, ${index + 1} of ${count}`}
        accessibilityActions={
          turnable ? [{ name: 'increment' }, { name: 'decrement' }] : []
        }
        onAccessibilityAction={e => {
          const up = e.nativeEvent.actionName === 'increment';
          const at = index + (up ? 1 : -1);
          const to = steps.units[at];
          if (!to || !turnable || !steps.go(to.anchorVerse)) return;
          AccessibilityInfo.announceForAccessibility(
            `${to.title}, ${at + 1} of ${count}`,
          );
        }}
        testID="passage-pericope-position"
      >
        {count <= MAX_DOTS ? (
          steps.units.map((u, i) => (
            <View
              key={u.key}
              style={i === index ? styles.activeDot : styles.dot}
            />
          ))
        ) : (
          <>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            <Text style={styles.count}>{`${index + 1} of ${count}`}</Text>
          </>
        )}
      </View>
      {width > 0 ? (
        <FlatList
          ref={listRef}
          testID="passage-pericope-pager"
          data={steps.units}
          keyExtractor={u => u.key}
          horizontal
          pagingEnabled
          scrollEnabled={!steps.locked}
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={index}
          getItemLayout={(_, i) => ({
            length: width,
            offset: width * i,
            index: i,
          })}
          onMomentumScrollEnd={e => {
            const i = Math.round(e.nativeEvent.contentOffset.x / width);
            const next = steps.units[i];
            if (!next || i === shown.current) return;
            steps.go(next.anchorVerse);
            // The pager follows the anchor, not the gesture: a save can refuse
            // the turn, and so can the leave prompt after `go` accepts it. A
            // turn that goes through changes `index`, which scrolls there.
            listRef.current?.scrollToIndex({
              index,
              animated: !reduceMotion,
            });
          }}
          extraData={script}
          renderItem={({ item }) => {
            const active = item.anchorVerse === steps.current;
            return (
              <ScrollView
                style={{ width }}
                contentContainerStyle={{
                  paddingBottom: Math.max(
                    fadeLarge + theme.spacing.lg,
                    hasMoreNotes
                      ? BUTTON_SIZE + theme.spacing.md + theme.spacing.lg
                      : 0,
                  ),
                  gap: theme.spacing.md,
                }}
                showsVerticalScrollIndicator={false}
                testID={`passage-pericope-page-${item.anchorVerse}`}
              >
                <Text style={styles.title}>{item.title}</Text>
                {active ? (
                  script ?? (
                    <Text style={styles.placeholder}>Loading passage…</Text>
                  )
                ) : (
                  <Text style={styles.placeholder}>Swipe to open</Text>
                )}
              </ScrollView>
            );
          }}
        />
      ) : null}
    </View>
  );
}

import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { beamFace, hashCode, inkFor, MIN_OFFSET } from './beamFace';
import {
  ReviewerAvatar,
  ReviewerTurnOrder,
  type ReviewerAvatarRing,
} from './ReviewerAvatar';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
import { nextPrimitives } from '../../theme/nextPrimitives';
import { ColorModeScope, UiVersionOverride } from '../../theme/useTheme';

jest.mock('../../services/storage', () => ({
  kvStorage: { getItemSync: jest.fn(), setItemSync: jest.fn() },
}));

const theme = resolveTheme('next', 'accent');
// Unlabeled faces hide from TalkBack, so their parts are hidden elements.
const HIDDEN = { includeHiddenElements: true };
const flat = (style: unknown) =>
  Object.assign({}, ...(Array.isArray(style) ? style.flat(3) : [style]));

function renderAvatar(ring: ReviewerAvatarRing, label?: string) {
  return render(
    <UiVersionOverride value="next">
      <ColorModeScope value="accent">
        <ReviewerAvatar
          name="Naomi"
          size={48}
          ring={ring}
          playbackProgress={0.5}
          accessibilityLabel={label}
          testID="face"
        />
      </ColorModeScope>
    </UiVersionOverride>,
  );
}

describe('beamFace', () => {
  it('gives the same name the same face, a hue over its own tint', () => {
    const colors = theme.avatar.colors;
    expect(beamFace('Naomi', colors)).toEqual(beamFace('Naomi', colors));
    for (const name of ['Naomi', 'Joseph', 'Grace', 'Amani', 'Peter']) {
      const face = beamFace(name, colors);
      expect(colors).toContainEqual({
        face: face.wrapperColor,
        tint: face.backgroundColor,
      });
    }
  });

  it('takes the color at a turn, so six turns get six colors', () => {
    const colors = theme.avatar.colors;
    const faces = [0, 1, 2, 3, 4, 5].map(turn =>
      beamFace('Naomi', colors, turn),
    );
    expect(faces.map(f => f.wrapperColor)).toEqual(colors.map(c => c.face));
    expect(faces.map(f => f.backgroundColor)).toEqual(colors.map(c => c.tint));
  });

  it('keeps every body far enough off center for its tint to show', () => {
    const names = ['Grace', 'Peter', 'Naomi', 'Joseph', 'Amani', 'Tendai'];
    for (let i = 0; i < 200; i++) names.push(`Reviewer ${i}`);
    for (const name of names) {
      const face = beamFace(name, theme.avatar.colors);
      expect(
        Math.hypot(face.wrapperTranslateX, face.wrapperTranslateY),
      ).toBeGreaterThanOrEqual(MIN_OFFSET - 1e-9);
    }
  });

  it('draws the eyes and mouth in whichever ink reads on the face', () => {
    const { ink, inkOnDark } = theme.avatar;
    expect(inkFor(nextPrimitives.cat.orange, ink, inkOnDark)).toBe(ink);
    expect(inkFor(nextPrimitives.cat.green, ink, inkOnDark)).toBe(inkOnDark);
    expect(inkFor(nextPrimitives.cat.purple, ink, inkOnDark)).toBe(inkOnDark);
  });

  it('gives different names different faces', () => {
    const faces = ['Naomi', 'Joseph', 'Grace', 'Amani', 'Tendai', 'Peter'].map(
      n => JSON.stringify(beamFace(n, theme.avatar.colors)),
    );
    expect(new Set(faces).size).toBe(faces.length);
  });

  it('hashes to a non-negative number', () => {
    expect(hashCode('')).toBe(0);
    expect(
      hashCode('a long reviewer name that overflows'),
    ).toBeGreaterThanOrEqual(0);
  });
});

describe('ReviewerAvatar', () => {
  beforeEach(() => mockPreferenceStore());

  it('is hidden from TalkBack unless it names the person', async () => {
    await renderAvatar('none');
    expect(
      screen.getByTestId('face', HIDDEN).props.importantForAccessibility,
    ).toBe('no-hide-descendants');
    await renderAvatar('none', 'Naomi is reviewing');
    expect(screen.getByLabelText('Naomi is reviewing')).toBeTruthy();
  });

  it('draws only a bg/default gap for Gap', async () => {
    await renderAvatar('gap');
    expect(
      flat(screen.getByTestId('face-gap', HIDDEN).props.style).backgroundColor,
    ).toBe(theme.roles.bgDefault);
    expect(screen.queryByTestId('face-ring', HIDDEN)).toBeNull();
  });

  it('adds fg/primary for Selected and accent/comment for Recording', async () => {
    await renderAvatar('selected');
    expect(
      flat(screen.getByTestId('face-ring', HIDDEN).props.style).backgroundColor,
    ).toBe(theme.roles.fgPrimary);
    await renderAvatar('recording');
    expect(
      flat(screen.getByTestId('face-ring', HIDDEN).props.style).backgroundColor,
    ).toBe(theme.roles.accentComment);
  });

  it('colors a reviewer by their turn inside a session, else by name', async () => {
    const colors = theme.avatar.colors;
    const byName = beamFace('Naomi', colors).wrapperColor;
    expect(byName).not.toBe(colors[1].face);
    const tree = () => JSON.stringify(screen.toJSON());
    // react-native-svg hands fills to native as opaque ARGB numbers.
    const fill = (hex: string) =>
      `"payload":${0xff000000 + parseInt(hex.slice(1), 16)}`;
    const face = (
      <UiVersionOverride value="next">
        <ColorModeScope value="accent">
          <ReviewerAvatar name="Naomi" />
        </ColorModeScope>
      </UiVersionOverride>
    );
    await render(
      <ReviewerTurnOrder.Provider value={['Joseph', 'Naomi']}>
        {face}
      </ReviewerTurnOrder.Provider>,
    );
    expect(tree()).toContain(fill(colors[1].face));
    expect(tree()).toContain(fill(colors[1].tint));
    expect(tree()).not.toContain(fill(byName));
    await render(face);
    expect(tree()).toContain(fill(byName));
  });

  it('draws the eyes and mouth light on a dark face, dark on a light one', async () => {
    const tree = () => JSON.stringify(screen.toJSON());
    const fill = (hex: string) =>
      `"payload":${0xff000000 + parseInt(hex.slice(1), 16)}`;
    const { ink, inkOnDark } = theme.avatar;
    // Turn 0 is green, turn 3 yellow.
    const order = ['Naomi', 'Joseph', 'Grace', 'Amani'];
    const face = (name: string) => (
      <ReviewerTurnOrder.Provider value={order}>
        <UiVersionOverride value="next">
          <ColorModeScope value="accent">
            <ReviewerAvatar name={name} />
          </ColorModeScope>
        </UiVersionOverride>
      </ReviewerTurnOrder.Provider>
    );
    await render(face('Naomi'));
    expect(tree()).toContain(fill(inkOnDark));
    expect(tree()).not.toContain(fill(ink));
    await render(face('Amani'));
    expect(tree()).toContain(fill(ink));
    expect(tree()).not.toContain(fill(inkOnDark));
  });

  it('draws a progress ring for Playback', async () => {
    await renderAvatar('playback');
    expect(screen.getByTestId('face-playback', HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId('face-gap', HIDDEN)).toBeNull();
  });
});

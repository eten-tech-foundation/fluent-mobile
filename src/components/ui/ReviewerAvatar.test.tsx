import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { beamFace, hashCode } from './beamFace';
import { ReviewerAvatar, type ReviewerAvatarRing } from './ReviewerAvatar';
import { mockPreferenceStore } from '../../test/mocks/preferenceStore';
import { resolveTheme } from '../../theme';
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
  it('gives the same name the same face, with colors from the palette', () => {
    const palette = theme.avatar.palette;
    expect(beamFace('Naomi', palette)).toEqual(beamFace('Naomi', palette));
    const face = beamFace('Joseph', palette);
    expect(palette).toContain(face.wrapperColor);
    expect(palette).toContain(face.backgroundColor);
  });

  it('gives different names different faces', () => {
    const faces = ['Naomi', 'Joseph', 'Grace', 'Amani', 'Tendai', 'Peter'].map(
      n => JSON.stringify(beamFace(n, theme.avatar.palette)),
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

  it('draws a progress ring for Playback', async () => {
    await renderAvatar('playback');
    expect(screen.getByTestId('face-playback', HIDDEN)).toBeTruthy();
    expect(screen.queryByTestId('face-gap', HIDDEN)).toBeNull();
  });
});

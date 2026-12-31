import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import SettingsScreen from './SettingsScreen';
import { hrefs } from '../../navigation/hrefs';

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockGetKnownUserIds = jest.fn(() => [] as string[]);

jest.mock('expo-router', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  useFocusEffect: () => {},
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('../../components/layout/ScreenContainer', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    ScreenContainer: ({ children }: { children: React.ReactNode }) => (
      <View>{children}</View>
    ),
  };
});

jest.mock('../../components/ui/SettingsListRow', () => {
  const { Text, TouchableOpacity, View } = require('react-native');
  return {
    SettingsNavigationRow: ({
      title,
      onPress,
      testID,
      disabled,
    }: {
      title: string;
      onPress: () => void;
      testID?: string;
      disabled?: boolean;
    }) => (
      <TouchableOpacity
        testID={testID}
        onPress={onPress}
        disabled={disabled}
        accessibilityState={{ disabled: Boolean(disabled) }}
      >
        <Text>{title}</Text>
      </TouchableOpacity>
    ),
    SettingsDestructiveRow: ({
      title,
      testID,
    }: {
      title: string;
      testID?: string;
    }) => (
      <TouchableOpacity testID={testID}>
        <Text>{title}</Text>
      </TouchableOpacity>
    ),
    SettingsToggleRow: () => <View />,
    SettingsSegmentedRow: () => <View />,
  };
});

jest.mock('../../components/layout/StackScreenHeader', () => {
  const { View } = require('react-native');
  return { StackScreenHeader: () => <View /> };
});

jest.mock('../../navigation/AuthSessionProvider', () => ({
  useAuthSession: () => ({
    signOut: jest.fn(),
    notifyUserSwitched: jest.fn(),
  }),
}));

jest.mock('../../hooks/usePreferences', () => ({
  usePreferences: () => ({
    uploadOverCellular: false,
    setUploadOverCellular: jest.fn(),
  }),
}));

jest.mock('../../hooks/useDraftingUnit', () => ({
  useDraftingUnit: () => ({
    draftingUnit: 'verse',
    setDraftingUnit: jest.fn(),
  }),
}));

jest.mock('../../hooks/useReauthRequired', () => ({
  useReauthRequired: () => ({ reauthRequired: false }),
}));

jest.mock('../../services/storage', () => ({
  getKnownUserIds: () => mockGetKnownUserIds(),
  MAX_DEVICE_ACCOUNTS: 3,
}));

jest.mock('../../services/accountSession', () => ({
  signOutCurrentDeviceAccount: jest.fn(),
}));

jest.mock('../../services/pausedTakes', () => ({
  clearAllPausedTakes: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { create: () => ({ info: jest.fn(), error: jest.fn() }) },
}));

describe('SettingsScreen add user', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetKnownUserIds.mockReturnValue([]);
  });

  it('replaces onto add-user so Settings is not left over login (#863)', async () => {
    const { getByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-add-user'));

    expect(mockReplace).toHaveBeenCalledWith(hrefs.addUser);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('does not open add-user when the device is at the account limit', async () => {
    mockGetKnownUserIds.mockReturnValue(['1', '2', '3']);
    const { getByTestId } = await render(<SettingsScreen />);

    await fireEvent.press(getByTestId('settings-add-user'));

    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

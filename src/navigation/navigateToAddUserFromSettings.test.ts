import { hrefs } from './hrefs';
import { navigateToAddUserFromSettings } from './navigateToAddUserFromSettings';

describe('navigateToAddUserFromSettings', () => {
  it('replaces onto add-user so Settings does not stay over login (#863)', () => {
    const replace = jest.fn();

    navigateToAddUserFromSettings({ replace });

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(hrefs.addUser);
  });
});

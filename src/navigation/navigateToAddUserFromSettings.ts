import { hrefs } from './hrefs';

type AddUserRouter = {
  replace: (href: typeof hrefs.addUser) => void;
};

/**
 * Opens Add user from Settings. Settings is a Drawer sibling of `(stack)`,
 * so `push` leaves Settings focused over the add-user LoginScreen (#863).
 * `replace` leaves Settings first so a failed sign-in is visible.
 */
export function navigateToAddUserFromSettings(router: AddUserRouter): void {
  router.replace(hrefs.addUser);
}

// The sign-in accounts (Firebase Authentication). Called only by the drain,
// to delete the login of a person who deleted their account.
export interface AccountDirectory {
  // Deletes the person's login. A login already gone counts as done.
  deleteLogin(actorId: string): Promise<void>;
}

export class AccountDirectoryError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'AccountDirectoryError';
    this.recoverable = recoverable;
  }
}

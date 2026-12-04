import { AccountDirectoryError, type AccountDirectory } from '@mbh/provider-interfaces';

// Sign-in accounts held in memory, for the drain's tests and the emulators.
export class InMemoryAccountDirectory implements AccountDirectory {
  readonly logins = new Set<string>();
  readonly calls: string[] = [];
  private readonly fails: { message: string; recoverable: boolean }[] = [];

  add(...actorIds: string[]): this {
    for (const id of actorIds) this.logins.add(id);
    return this;
  }

  failOnce(message = 'scripted directory failure', recoverable = true): this {
    this.fails.push({ message, recoverable });
    return this;
  }

  async deleteLogin(actorId: string): Promise<void> {
    this.calls.push(actorId);
    const fail = this.fails.shift();
    if (fail !== undefined) throw new AccountDirectoryError(fail.message, fail.recoverable);
    this.logins.delete(actorId);
  }
}

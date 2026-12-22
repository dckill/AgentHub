export type InitializationGateState = 'idle' | 'loading' | 'ready';

export class RecoverableInitializationGate {
    private initialized = false;
    private resetting: Promise<void> | null = null;
    private pending: Promise<void> | null = null;

    get state(): InitializationGateState {
        if (this.pending || this.resetting) return 'loading';
        return this.initialized ? 'ready' : 'idle';
    }

    async run(operation: () => Promise<void>, rollback: () => Promise<void> | void): Promise<void> {
        while (this.resetting) await this.resetting;
        if (this.initialized) return;
        if (this.pending) return await this.pending;

        // Share the rollback as well as the operation. A reset must never let an
        // old rollback clear a replacement account after it starts.
        const attempt = this.initialize(operation, rollback);
        this.pending = attempt;
        try {
            await attempt;
        } finally {
            if (this.pending === attempt) this.pending = null;
        }
    }

    private async initialize(operation: () => Promise<void>, rollback: () => Promise<void> | void) {
        try {
            await operation();
            this.initialized = true;
        } catch (error) {
            this.initialized = false;
            try {
                await rollback();
            } catch (rollbackError) {
                throw new AggregateError([error, rollbackError], 'Initialization and rollback both failed');
            }
            throw error;
        }
    }

    async reset(cleanup: () => Promise<void> | void): Promise<void> {
        if (this.resetting) return this.resetting;
        const reset = this.performReset(cleanup);
        this.resetting = reset;
        try {
            await reset;
        } finally {
            this.resetting = null;
        }
    }

    private async performReset(cleanup: () => Promise<void> | void) {
        const pending = this.pending;
        const cleanupErrors: unknown[] = [];
        try {
            await cleanup();
        } catch (error) {
            cleanupErrors.push(error);
        }
        if (pending) {
            try {
                await pending;
            } catch {
                // run() propagates the initialization error to its own caller.
            }
        }
        try {
            await cleanup();
        } catch (error) {
            cleanupErrors.push(error);
        } finally {
            this.initialized = false;
            this.pending = null;
        }
        if (cleanupErrors.length === 1) throw cleanupErrors[0];
        if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'Initialization cleanup failed');
    }
}

/** A corrupt record must not keep the account refresh queue busy indefinitely. */
export class SnapshotRetry {
    private delay = 1000;
    private timer?: ReturnType<typeof setTimeout>;

    schedule(refresh: () => void) {
        if (this.timer !== undefined) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            refresh();
        }, this.delay);
        this.delay = Math.min(this.delay * 2, 60_000);
    }

    reset() {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.delay = 1000;
    }
}

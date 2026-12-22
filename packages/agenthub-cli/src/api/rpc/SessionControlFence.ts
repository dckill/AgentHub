import { SessionControlStateSchema, type SessionControlState } from '@artsum/agenthub-wire';

type CallerControl = { epoch: number; deviceId: string };

/**
 * Admission fence backed by the authenticated server's authorization state.
 * This trusts that server as authority; it does not defend against its compromise.
 * Revocation applies before handler admission, not to already-started effects.
 */
export class SessionControlFence {
    private generation = 0;
    private connected = false;
    private state: SessionControlState | null = null;
    private conflicted = false;
    private inFlight: Promise<boolean> | null = null;

    constructor(private readonly sessionId: string, private readonly fetchSnapshot: () => Promise<unknown>, private readonly deadlineMs = 2_500) {}

    async connect(): Promise<void> {
        this.disconnect();
        this.connected = true;
        await this.refresh();
    }

    disconnect(): void {
        this.generation++;
        this.connected = false;
        this.state = null;
        this.conflicted = false;
        this.inFlight = null;
    }

    apply(value: unknown): boolean {
        // Require an explicit epoch even while wire schemas accept older readers.
        if (!this.connected || !value || typeof value !== 'object' || !('controlEpoch' in value) || value.controlEpoch === undefined) return false;
        const parsed = SessionControlStateSchema.safeParse(value);
        if (!parsed.success || parsed.data.sessionId !== this.sessionId) return false;
        const next = parsed.data;
        if (this.state && next.controlEpoch < this.state.controlEpoch) return true;
        if (this.state && next.controlEpoch === this.state.controlEpoch) {
            if (next.activeDeviceId !== this.state.activeDeviceId) this.conflicted = true;
            return !this.conflicted;
        }
        this.state = next;
        this.conflicted = false;
        return true;
    }

    async authorize(control: CallerControl | undefined): Promise<boolean> {
        if (!this.connected || !control || !Number.isSafeInteger(control.epoch) || control.epoch < 0 || !control.deviceId) return false;
        const generation = this.generation;
        // Never grant from cache: fetch may be shared only while it is in flight.
        if (!await this.refresh() || generation !== this.generation || !this.connected) return false;
        return !this.conflicted && this.state !== null && this.state.controlEpoch === control.epoch && this.state.activeDeviceId === control.deviceId;
    }

    private refresh(): Promise<boolean> {
        if (!this.connected) return Promise.resolve(false);
        if (this.inFlight) return this.inFlight;
        const generation = this.generation;
        const operation = new Promise<boolean>((resolve) => {
            let settled = false;
            const finish = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
            const timer = setTimeout(() => finish(false), this.deadlineMs);
            Promise.resolve().then(() => this.fetchSnapshot()).then(value => {
                if (settled || generation !== this.generation || !this.connected) return finish(false);
                if (!value || typeof value !== 'object' || !('result' in value) || value.result !== 'state') return finish(false);
                finish(this.apply(value));
            }, () => finish(false));
        });
        this.inFlight = operation;
        void operation.finally(() => { if (this.inFlight === operation) this.inFlight = null; });
        return operation;
    }
}

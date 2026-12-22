export type MessageFetchMode = 'latest' | 'catchup';

export interface MessageFetchModeInput {
    afterSeq: number | undefined;
    hasLocalMessages: boolean;
}

/** Selects the initial latest-page load versus incremental message catch-up. */
export function getMessageFetchMode(input: MessageFetchModeInput): MessageFetchMode {
    // Cursor state can outlive the bounded message cache. Catch-up alone
    // would return an empty page for an idle conversation with an old cursor.
    return input.hasLocalMessages ? 'catchup' : 'latest';
}

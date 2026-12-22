export type ArchiveFallbackRequest = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

export async function archiveSessionOnServer(options: {
  serverUrl: string;
  sessionId: string;
  token: string;
  metadata?: string;
  expectedMetadataVersion?: number;
  runnerEpoch?: number;
  request?: ArchiveFallbackRequest;
}): Promise<{ ok: true; metadataSkipped?: boolean } | { ok: false; reason: 'http' | 'network'; status?: number }> {
  const request = options.request ?? (fetch as unknown as ArchiveFallbackRequest);
  try {
    const carriesMetadata = typeof options.metadata === 'string'
      && typeof options.expectedMetadataVersion === 'number';
    const hasBody = carriesMetadata || options.runnerEpoch !== undefined;
    const response = await request(
      `${options.serverUrl}/v1/sessions/${encodeURIComponent(options.sessionId)}/archive`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: {
          Authorization: `Bearer ${options.token}`,
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(hasBody ? {
          body: JSON.stringify({
            ...(carriesMetadata ? { metadata: options.metadata, expectedMetadataVersion: options.expectedMetadataVersion } : {}),
            runnerEpoch: options.runnerEpoch,
          }),
        } : {}),
      },
    );
    // A title/metadata write by the same runner can invalidate its startup
    // metadata version. Only retry the lifecycle write with the original epoch.
    if (response.status === 409 && carriesMetadata && options.runnerEpoch !== undefined) {
      const retry = await archiveSessionOnServer({ ...options, metadata: undefined, expectedMetadataVersion: undefined });
      return retry.ok ? { ok: true, metadataSkipped: true } : retry;
    }
    if (!response.ok) return { ok: false, reason: 'http', status: response.status };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

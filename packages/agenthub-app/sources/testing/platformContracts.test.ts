import { beforeAll, expect, it } from 'vitest';
import { installNativeHost } from './nativeHost';
import { toSafeFileName, toCamelCase } from '@/utils/stringUtils';
import { formatPermissionParams } from '@/utils/formatPermissionParams';
import { getMessagePreview, isMessageFromAssistant } from '@/utils/messageUtils';
import { entityColor, entitySessionColor } from '@/components/entityColor';
import { getCurrentPushDeviceMetadata } from '@/sync/pushDeviceMetadata.web';
import { appendFormFile } from '@/sync/uploadFormFile.web';
import { subscribeExternalShareLinks } from '@/utils/externalShareLinkListener.web';
import { isRunningOnMac } from '@/utils/platform.web';
import { hapticsError, hapticsLight } from '@/components/haptics.web';

beforeAll(installNativeHost);
it('keeps previews, paths and permission summaries compact', () => {
    expect(toSafeFileName('A:/file * test')).toBe('afile-test');
    expect(toCamelCase('CLI agent-list')).toBe('cliAgentList');
    expect(formatPermissionParams({ path: 'very-long-path', mode: 'rw', other: 2 }, 2, 6)).toBe(
        'path: very..\nmode: rw\n+1 more',
    );
    const message = {
        content: { role: 'user', content: { type: 'text', text: '**hello** [图](file.png)' } },
    } as any;
    expect(getMessagePreview(message)).toBe('hello 图');
    expect(isMessageFromAssistant(message)).toBe(false);
    expect(entitySessionColor({ metadata: { path: '/Repo', machineId: 'm' } } as any)).toBe(
        entityColor('/repo$m'),
    );
});
it('keeps native-only subscriptions and haptics inactive on the browser', () => {
    expect(isRunningOnMac()).toBe(false);
    expect(getCurrentPushDeviceMetadata()).toEqual({ deviceLabel: 'web device', appLabel: null });
    expect(
        subscribeExternalShareLinks(() => {
            throw new Error('unexpected link');
        })(),
    ).toBeUndefined();
    hapticsLight();
    hapticsError();
});
it('preserves binary bytes in native encoding, browser upload and delayed sodium initialization', async () => {
    const native = await import('@/encryption/base64.native');
    const bytes = Uint8Array.of(0, 255, 128, 123);
    expect(native.decodeBase64(native.encodeBase64(bytes))).toEqual(bytes);
    const body = new FormData();
    const dispose = await appendFormFile(body, bytes, 'upload', 'demo.png', 'image/png');
    const file = body.get('upload') as File;
    expect(file.name).toBe('demo.png');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    await dispose();
    const { default: sodium } = await import('@/encryption/libsodium.lib.web');
    await sodium.ready;
    expect(sodium.to_hex(bytes)).toBe('00ff807b');
});
it('keeps native and web QR pixels identical even along the border', async () => {
    const native = await import('@/components/qr');
    const web = await import('@/components/qr/qrMatrix.web');
    const a = native.createQRMatrix('中文-test', 'medium');
    const b = await web.createQRMatrix('中文-test', 'medium');
    expect(b.bits).toEqual(a.bits);
    for (const i of [-1, 0, 8, 14, a.size - 1, a.size]) expect(b.getNeighbors(i, i)).toEqual(a.getNeighbors(i, i));
});
it('rejects mismatched callback origin, path and duplicate authorization fields', async () => {
    const { parseCallbackUrl, buildAuthorizationUrl } = await import('@/utils/oauth');
    expect(new URL(buildAuthorizationUrl('challenge', 'state')).searchParams.get('state')).toBe('state');
    expect(parseCallbackUrl('http://localhost:54545/callback?code=one&state=S')).toMatchObject({
        code: 'one',
        state: 'S',
    });
    for (const url of [
        'https://localhost.example/callback?code=x',
        'http://localhost:54545/callback2?code=x',
        'http://localhost:54545/callback?code=one&code=two',
    ])
        expect(parseCallbackUrl(url)).toEqual({});
});

import { getCurrentLanguage } from './index';
import { runtimeEn } from './nativeRuntime';
import { runtimeZh } from './nativeRuntime.zh';

export function runtimeLabel(key: keyof typeof runtimeEn) {
    const language = getCurrentLanguage();
    return (language === 'zh-Hans' || language === 'zh-Hant' ? runtimeZh : runtimeEn)[key];
}

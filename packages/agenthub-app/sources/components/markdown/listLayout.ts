/** Match the first text line, including the system's font multiplier on native. */
export function listMarkerLayout(s: (base: number) => number, fontScale: number, digits = 0) {
    const height = s(20) * fontScale;
    return {
        height,
        width: digits ? Math.max(s(24), s(11) * digits * 0.7 + s(10)) * fontScale : height,
        marginTop: (s(24) * fontScale - height) / 2,
        marginRight: s(8),
        borderRadius: height / 2,
        flexShrink: 0,
    };
}

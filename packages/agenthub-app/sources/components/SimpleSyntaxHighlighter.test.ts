import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { installNativeHost } from '@/testing/nativeHost';

import { lightTheme } from '@/theme';
import { getSyntaxHighlighterColors } from './syntaxHighlighterColors';
import { resolveSyntaxHighlighterMode } from './syntaxHighlighterMode';

describe('SimpleSyntaxHighlighter', () => {
    it('keeps web line numbers unselectable while source text remains selectable', async () => {
        installNativeHost();
        const { Platform } = await import('react-native');
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        Object.assign(Platform, { OS: 'web' });
        const { SimpleSyntaxHighlighter } = await import('./SimpleSyntaxHighlighter');
        const { act, create } = require('react-test-renderer');
        let view: ReturnType<typeof create>;
        await act(async () => {
            view = create(
                React.createElement(SimpleSyntaxHighlighter, {
                    code: 'hello\nworld',
                    language: null,
                    selectable: true,
                    showLineNumbers: true,
                    virtualized: false,
                }),
            );
        });
        try {
            const numbers = view.root
                .findAllByType('Text')
                .filter((node: any) => node.props.children === 1 || node.props.children === 2);
            expect(numbers).toHaveLength(2);
            for (const number of numbers) {
                expect(number.props.selectable).toBe(false);
                expect(number.parent.props.style.userSelect).toBe('none');
            }
            expect(view.root.findAllByType('Text').some((node: any) => node.props.selectable === true)).toBe(true);
        } finally {
            await act(async () => view.unmount());
            vi.unstubAllGlobals();
            vi.resetModules();
        }
    });
    it('uses virtualized rendering by default and allows inline rendering for nested markdown code blocks', () => {
        expect(resolveSyntaxHighlighterMode()).toBe('virtualized');
        expect(resolveSyntaxHighlighterMode(true)).toBe('virtualized');
        expect(resolveSyntaxHighlighterMode(false)).toBe('inline');
    });

    it('uses terminal-readable syntax colors on terminal code surfaces', () => {
        expect(getSyntaxHighlighterColors(lightTheme, 'terminal')).toMatchObject({
            default: lightTheme.colors.terminal.stdout,
            keyword: '#7DB7FF',
            string: '#7FE39F',
            function: '#FFD17A',
            comment: '#B8B0A3',
        });
    });

    it('uses contrast-safe comments and keywords on light code surfaces', () => {
        expect(getSyntaxHighlighterColors(lightTheme, 'default')).toMatchObject({
            keyword: '#2867C4',
            controlFlow: '#2867C4',
            comment: lightTheme.colors.textSecondary,
            docstring: lightTheme.colors.textSecondary,
        });
    });
});

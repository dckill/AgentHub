const parser = require('@typescript-eslint/parser');

const translatedText = {
    meta: { type: 'problem', schema: [], messages: { translate: '用户可见的文案请使用 t()。' } },
    create(context) {
        function check(node) {
            const value = node.type === 'TemplateLiteral' && !node.expressions.length
                ? node.quasis[0].value.cooked : node.value;
            if (typeof value === 'string' && /\p{L}/u.test(value)) {
                context.report({ node, messageId: 'translate' });
            }
        }
        return {
            JSXText: check,
            JSXExpressionContainer(node) {
                if (node.parent.type === 'JSXElement' || node.parent.type === 'JSXFragment') check(node.expression);
            },
            JSXAttribute(node) {
                if (!['title', 'label', 'accessibilityLabel', 'accessibilityHint', 'aria-label', 'placeholder'].includes(node.name.name)) return;
                if (node.value) check(node.value.expression ?? node.value);
            },
        };
    },
};

module.exports = [{
    files: ['sources/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/{dev,debug,testing,__tests__}/**'],
    languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { agenthub: { rules: { 'translated-text': translatedText } } },
    rules: {
        'agenthub/translated-text': 'error',
        'no-restricted-imports': ['error', { paths: [{
            name: 'react-native', importNames: ['Alert'], message: '使用 @/modal 处理跨端弹窗。',
        }] }],
    },
}, {
    files: ['sources/modal/**/*.{ts,tsx}'],
    rules: { 'no-restricted-imports': 'off' },
}];

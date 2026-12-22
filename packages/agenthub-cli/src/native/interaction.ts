import { z } from 'zod';

// Only render the subset we can validate. Browser authentication and secrets
// must stay on the originating machine, never in permission history.
const field = z
    .object({
        type: z.enum(['string', 'boolean', 'integer', 'number']),
        title: z.string().max(200).optional(),
        description: z.string().max(512).optional(),
        enum: z.array(z.string().max(200)).min(1).max(32).optional(),
        minLength: z.number().optional(),
        maxLength: z.number().optional(),
        minimum: z.number().optional(),
        maximum: z.number().optional(),
        default: z.unknown().optional(),
    })
    .strict();
const schema = z
    .object({
        type: z.literal('object'),
        properties: z.record(z.string(), field),
        required: z.array(z.string()).max(12).optional(),
        additionalProperties: z.literal(false).optional(),
        $schema: z.string().max(256).optional(),
    })
    .strict();
type Question = {
    id: string;
    header: string;
    question: string;
    allowText: boolean;
    multiSelect: false;
    options: { label: string; description: string }[];
};
type Ask = (questions: Question[]) => Promise<Record<string, string> | undefined>;

export async function elicit(request: Record<string, unknown>, ask: Ask) {
    const decline = { action: 'decline', content: null };
    if (request.mode && request.mode !== 'form') return decline;
    const raw = request.requestedSchema ?? request.requested_schema;
    const props = (raw as { properties?: unknown } | undefined)?.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props) || Object.hasOwn(props, '__proto__'))
        return decline;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return decline;
    const { properties, required = [] } = parsed.data;
    const entries = Object.entries(properties);
    const secret = /password|secret|token|private.?key|api.?key|passphrase|密钥|密码|口令|验证码|https?:\/\//i;
    if (
        !entries.length ||
        entries.length > 12 ||
        entries.some(
            ([key, f]) =>
                key.length > 128 ||
                (f.enum && f.type !== 'string') ||
                (typeof f.default === 'string' && f.default.length > 0 && !f.enum) ||
                (f.default != null && typeof f.default === 'object') ||
                (f.minLength ?? 0) > (f.maxLength ?? 4096) ||
                (f.minimum ?? -Infinity) > (f.maximum ?? Infinity),
        ) ||
        required.some((k) => !Object.hasOwn(properties, k)) ||
        secret.test(String(request.message)) ||
        entries.some(
            ([id, f]) =>
                !id ||
                ['__proto__', 'constructor', 'prototype'].includes(id) ||
                secret.test([id, f.title, f.description, ...(f.enum ?? [])].join(' ')),
        )
    )
        return decline;
    const questions: Question[] = entries.map(([id, f]) => {
        const labels = f.enum ?? (f.type === 'boolean' ? ['true', 'false'] : []);
        return {
            id,
            header: f.title ?? id,
            question: [String(request.message ?? '').slice(0, 512), f.description ?? id].filter(Boolean).join(' · '),
            options: labels.map((label) => ({ label, description: '' })),
            allowText: !labels.length,
            multiSelect: false,
        };
    });
    const answers = await ask(questions);
    if (!answers) return decline;
    const content: Record<string, unknown> = Object.create(null);
    for (const [key, f] of entries) {
        const text = Object.hasOwn(answers, key) ? answers[key] : undefined;
        if (text !== undefined && typeof text !== 'string') return decline;
        if (!text?.trim()) {
            if (required.includes(key)) return decline;
            continue;
        }
        if (text.length > 4096 || (f.enum && !f.enum.includes(text))) return decline;
        if (f.type === 'boolean') {
            if (!['true', 'false'].includes(text)) return decline;
            content[key] = text === 'true';
        } else if (f.type === 'string') {
            if (text.length < (f.minLength ?? 0) || text.length > (f.maxLength ?? 4096)) return decline;
            content[key] = text;
        } else {
            if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text.trim())) return decline;
            const n = Number(text);
            if (
                !Number.isFinite(n) ||
                (f.type === 'integer' && !Number.isSafeInteger(n)) ||
                n < (f.minimum ?? -Infinity) ||
                n > (f.maximum ?? Infinity)
            )
                return decline;
            content[key] = n;
        }
    }
    return { action: 'accept', content };
}

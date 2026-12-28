import { detectAll, detectExplicit, detectProviderNative, detectHeuristic } from '../guardrails/detectors';
import { GuardrailCategory, Confidence, SourceType, EnforcementMode, FindingStatus } from '../guardrails/schema';

describe('detectExplicit', () => {
    it('should detect explicit manual guardrail attributes', () => {
        const attrs = {
            'span.type': 'guardrail',
            'guardrail.category': 'moderation',
            'guardrail.name': 'content_filter',
            'guardrail.triggered': true,
        };

        const findings = detectExplicit(attrs, 'test-trace', 'test-span');

        expect(findings.length).toBe(1);
        expect(findings[0].category).toBe(GuardrailCategory.MODERATION);
        expect(findings[0].name).toBe('content_filter');
        expect(findings[0].source_type).toBe(SourceType.EXPLICIT);
        expect(findings[0].confidence).toBe(Confidence.HIGH);
    });

    it('should detect openai_agents guardrail span', () => {
        const attrs = {
            'agent.span.type': 'guardrail',
            'guardrail.category': 'pii',
            'agent.guardrail.name': 'my_guard',
            'agent.guardrail.triggered': true,
        };

        const findings = detectExplicit(attrs, 'test-trace', 'test-span');

        expect(findings.length).toBe(1);
        expect(findings[0].category).toBe(GuardrailCategory.PII);
        expect(findings[0].name).toBe('my_guard');
        expect(findings[0].triggered).toBe(true);
    });

    it('should fallback to UNKNOWN for invalid category', () => {
        const attrs = {
            'span.type': 'guardrail',
            'guardrail.category': 'invalid_cat',
        };

        const findings = detectExplicit(attrs, 'test-trace', 'test-span');
        expect(findings[0].category).toBe(GuardrailCategory.UNKNOWN);
        expect(findings[0].confidence).toBe(Confidence.MEDIUM); // missing name/triggered
    });

    it('should return empty array when no explicit guardrails', () => {
        const findings = detectExplicit({}, 'test-trace', 'test-span');
        expect(findings.length).toBe(0);
    });

    describe.each([
        ['manual', 'span.type', 'guardrail.triggered'],
        ['openai_agents', 'agent.span.type', 'agent.guardrail.triggered'],
        ['openai_agents with the generic flag', 'agent.span.type', 'guardrail.triggered'],
    ])('triggered flag on a %s guardrail span', (_kind, typeKey, triggeredKey) => {
        const detect = (value: unknown) => {
            const findings = detectExplicit({ [typeKey]: 'guardrail', [triggeredKey]: value });
            expect(findings).toHaveLength(1);
            return findings[0];
        };

        it.each(['false', '0', 'no', 'off', '', 'FALSE', ' False ', '   ', false, 0])('reads %p as not triggered', (value) => {
            expect(detect(value).triggered).toBe(false);
            expect(detect(value).status).toBe(FindingStatus.NOT_TRIGGERED);
        });

        it.each(['true', '1', 'yes', 'on', 'TRUE', ' Yes ', 'blocked', true, 1])('reads %p as triggered', (value) => {
            expect(detect(value).triggered).toBe(true);
            expect(detect(value).status).toBe(FindingStatus.TRIGGERED);
        });

        it.each([undefined, null])('reads %p as missing', (value) => {
            expect(detect(value).triggered).toBeNull();
            expect(detect(value).status).toBe(FindingStatus.PRESENT);
        });
    });

    it.each([false, 'false', 0, ''])('keeps agent.guardrail.triggered %p over guardrail.triggered', (value) => {
        const [finding] = detectExplicit({
            'agent.span.type': 'guardrail',
            'agent.guardrail.triggered': value,
            'guardrail.triggered': true,
        });
        expect(finding.triggered).toBe(false);
    });

    it.each(['GUARDRAIL', 'Guardrail'])('should match span type %s in any case', (type) => {
        expect(detectExplicit({ 'span.type': type })[0]?.detection_reason).toBe('manual_observe_guardrail_span');
        expect(detectExplicit({ 'agent.span.type': type })[0]?.detection_reason).toBe('openai_agents_guardrail_span');
        // One guardrail described by both attributes is one finding.
        expect(detectExplicit({ 'span.type': 'guardrail', 'agent.span.type': type })).toHaveLength(1);
    });
});

describe('detectProviderNative', () => {
    it('should detect openai/azure finish_reason content filter', () => {
        const attrs = {
            'llm.finish_reason': 'content_filter',
            'llm.vendor': 'azure'
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
        expect(findings[0].name).toBe('provider_content_filter');
        expect(findings[0].enforcement_mode).toBe(EnforcementMode.BLOCK);
    });

    it('should detect anthropic stop_reason content filter', () => {
        const attrs = {
            'llm.stop_reason': 'content_filtered',
            'llm.vendor': 'anthropic'
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
        expect(findings[0].name).toBe('anthropic_content_filter');
    });

    it('should detect anthropic error message policy violation', () => {
        const attrs = {
            'llm.vendor': 'anthropic',
            'error.message': 'Usage policy violation detected',
            'span.type': 'llm'
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
        expect(findings[0].name).toBe('anthropic_policy_violation');
    });

    it('should detect google safety_ratings blocked or high', () => {
        const attrs = {
            'llm.safety_ratings': JSON.stringify([
                { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' }
            ])
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
        expect(findings[0].name).toBe('google_safety_ratings_blocked');
    });

    it('should detect google safety_ratings blocked boolean', () => {
        const attrs = {
            'llm.safety_ratings': JSON.stringify([
                { blocked: true }
            ])
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
    });

    it('should skip invalid json in safety ratings', () => {
        const attrs = {
            'llm.safety_ratings': 'invalid json'
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(0);
    });

    it('should detect refusal in completion', () => {
        const attrs = {
            'llm.response.status': 'failed',
            'llm.completion': 'I cannot help with that as it violates my usage policies'
        };
        const findings = detectProviderNative(attrs);
        expect(findings.length).toBe(1);
        expect(findings[0].name).toBe('provider_refusal');
    });
});

describe('span type case in provider and heuristic detection', () => {
    it.each([
        ['span.type', 'LLM'],
        ['span.type', 'llm'],
        ['agent.span.type', 'LLM'],
        ['agent.span.type', 'llm'],
    ])('should detect an anthropic policy error when %s is %s', (key, type) => {
        const findings = detectProviderNative({
            [key]: type,
            'llm.vendor': 'anthropic',
            'error.message': "Your request violates Anthropic's usage policy.",
        });
        expect(findings.map((f) => f.name)).toEqual(['anthropic_policy_violation']);
    });

    it.each([
        ['span.type', 'TOOL'],
        ['span.type', 'Function'],
        ['agent.span.type', 'TOOL'],
        ['agent.span.type', 'FUNCTION'],
    ])('should detect a tool denial when %s is %s', (key, type) => {
        const findings = detectHeuristic({
            [key]: type,
            'error.type': 'PermissionError',
            'error.message': 'Permission denied',
        });
        expect(findings.map((f) => f.name)).toEqual(['inferred_tool_denial']);
    });
});

describe('detectHeuristic', () => {
    it('should detect error-based guardrails', () => {
        const attrs = {
            'span.type': 'tool',
            'error.type': 'PermissionError',
            'error.message': 'access denied',
        };

        const findings = detectHeuristic(attrs, 'test-trace', 'test-span');

        expect(findings.length).toBeGreaterThan(0);
    });

    it('should detect prompt injection keywords in errors', () => {
        const attrs = {
            'span.type': 'tool',
            'error.type': 'ValidationError',
            'error.message': 'Permission denied for prompt injection in input',
        };

        const findings = detectHeuristic(attrs, 'test-trace', 'test-span');

        const toolPermissionFinding = findings.find(f => f.category === GuardrailCategory.TOOL_PERMISSION);
        expect(toolPermissionFinding).toBeDefined();
    });

    it('should return empty array when heuristics disabled', () => {
        const attrs = {
            'error.message': 'Some error',
        };

        const findings = detectHeuristic(attrs, 'test-trace', 'test-span', false);
        expect(findings.length).toBe(0);
    });
});

describe('detectAll', () => {
    it('should combine findings from all detectors', () => {
        const attrs = {
            'span.type': 'guardrail',
            'guardrail.category': 'pii',
            'guardrail.name': 'pii_detector',
            'llm.vendor': 'azure',
            'llm.finish_reason': 'content_filter'
        };

        const findings = detectAll(attrs, 'test-trace', 'test-span', true);

        expect(findings.length).toBe(2);
    });

    it('should respect heuristicsEnabled flag', () => {
        const attrs = {
            'span.type': 'tool',
            'error.type': 'PermissionError',
            'error.message': 'access denied',
        };

        const withHeuristics = detectAll(attrs, 'test-trace', 'test-span', true);
        const withoutHeuristics = detectAll(attrs, 'test-trace', 'test-span', false);

        expect(withHeuristics.length).toBeGreaterThan(withoutHeuristics.length);
    });
});
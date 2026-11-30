import type { LanguageModel, ModelMessage } from 'ai';
import { z } from 'zod';
import { assertionSchema, type Assertion } from '../artifact.js';
import type { LlmClient, LlmUsage } from '../llm/client.js';

// Selectors are a list, not a name-keyed object: providers with native structured output (Anthropic outputFormat,
// used for models that reject forced tool use, e.g. claude-sonnet-5-5) close every object schema with
// additionalProperties: false, so a free-keyed record could only ever come back empty.
export const codegenOutputSchema = z.object({
  engine: z.enum(['playwright', 'cheerio']),
  selectors: z.array(
    z.object({
      name: z.string().min(1),
      css: z.string().min(1),
      description: z.string(),
      expect: z.enum(['one', 'many', 'maybe']),
    }),
  ),
  inputs: z.array(
    z.object({
      name: z.string().min(1),
      description: z.string(),
      secret: z.boolean(),
      required: z.boolean(),
    }),
  ),
  assertions: z.array(assertionSchema),
  code: z.string().min(1),
  notes: z.string(),
});

type RawCodegenOutput = z.infer<typeof codegenOutputSchema>;

export type CodegenOutput = Omit<RawCodegenOutput, 'selectors'> & {
  selectors: Record<string, { css: string; description: string; expect: 'one' | 'many' | 'maybe' }>;
  assertions: Assertion[];
};

const CODEGEN_MAX_OUTPUT_TOKENS = 64_000;

/**
 * One structured-output call on an owned conversation. The caller appends the
 * returned assistant JSON + a failure digest to `messages` for repair turns, so
 * the cached prefix keeps paying across attempts.
 */
export async function runCodegenCall(opts: {
  llm: LlmClient;
  model: LanguageModel;
  messages: ModelMessage[];
  signal?: AbortSignal;
}): Promise<{ output: CodegenOutput; usage: LlmUsage; assistantContent: string }> {
  const { object, usage } = await opts.llm.generateObject({
    model: opts.model,
    messages: opts.messages,
    schema: codegenOutputSchema,
    maxOutputTokens: CODEGEN_MAX_OUTPUT_TOKENS,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const raw = object as RawCodegenOutput;
  const selectors: CodegenOutput['selectors'] = {};
  for (const { name, ...def } of raw.selectors) selectors[name] = def;
  // Repair turns replay the model's own answer, in the shape the schema asks for.
  return { output: { ...raw, selectors } as CodegenOutput, usage, assistantContent: JSON.stringify(raw) };
}

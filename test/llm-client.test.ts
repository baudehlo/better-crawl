import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const generateText = vi.hoisted(() => vi.fn());

vi.mock('ai', () => ({
  generateText,
  Output: { object: (opts: unknown) => ({ __output: opts }) },
  stepCountIs: (n: number) => ({ __stopWhen: n }),
  ToolChoiceViolationError: { isInstance: (err: unknown) => (err as Error | undefined)?.name === 'AI_ToolChoiceViolationError' },
}));

const { createLlmClient, usageOf } = await import('../src/llm/client.js');
const { GenerationRefusedError } = await import('../src/errors.js');

const MODEL = 'fake-model' as never;

beforeEach(() => {
  generateText.mockReset();
});

describe('createLlmClient().runAgentLoop', () => {
  it('returns usage and step count from the SDK result', async () => {
    generateText.mockResolvedValue({
      finishReason: 'stop',
      totalUsage: { inputTokens: 11, outputTokens: 22 },
      steps: [1, 2, 3], response: { messages: [] },
    });
    const client = createLlmClient();
    const onStepFinish = vi.fn();
    const signal = new AbortController().signal;
    const result = await client.runAgentLoop({
      model: MODEL,
      system: 'sys',
      prompt: 'go',
      tools: {},
      maxSteps: 5,
      onStepFinish,
      signal,
    });
    expect(result).toEqual({ usage: { inputTokens: 11, outputTokens: 22 }, steps: 3, messages: [{ role: 'user', content: 'go' }] });
    const call = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.system).toBe('sys');
    expect(call.messages).toEqual([{ role: 'user', content: 'go' }]);
    // the caller signal is merged with the hang-breaker timeout
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
    expect((call.abortSignal as AbortSignal).aborted).toBe(false);
    // the loop counts each step's tokens, then hands the step to the caller
    const step = { usage: { inputTokens: 1, outputTokens: 2 }, response: { messages: [] } };
    await (call.onStepFinish as (s: unknown) => Promise<void>)(step);
    expect(onStepFinish).toHaveBeenCalledWith(step);
    expect(call.stopWhen).toEqual({ __stopWhen: 5 });
  });

  it('defaults missing token counts to 0 and omits optional params', async () => {
    generateText.mockResolvedValue({
      finishReason: 'stop',
      totalUsage: {},
      steps: [], response: { messages: [] },
    });
    const client = createLlmClient();
    const result = await client.runAgentLoop({
      model: MODEL,
      system: 's',
      prompt: 'p',
      tools: {},
      maxSteps: 1,
    });
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    const call = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.abortSignal).toBeInstanceOf(AbortSignal); // timeout signal is always attached
  });

  it('throws GenerationRefusedError on a content filter', async () => {
    generateText.mockResolvedValue({
      finishReason: 'content-filter',
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      steps: [], response: { messages: [] },
    });
    const client = createLlmClient();
    await expect(
      client.runAgentLoop({ model: MODEL, system: 's', prompt: 'p', tools: {}, maxSteps: 1 }),
    ).rejects.toThrow(GenerationRefusedError);
  });
});

describe('createLlmClient().runAgentLoop finalTool', () => {
  it('forces the named tool on the last steps of the budget, and only there', async () => {
    generateText.mockResolvedValue({ finishReason: 'stop', totalUsage: {}, steps: [], response: { messages: [] } });
    const client = createLlmClient();
    await client.runAgentLoop({ model: MODEL, system: 's', prompt: 'p', tools: {}, maxSteps: 40, finalTool: 'report_findings' });
    const call = generateText.mock.calls[0]?.[0] as {
      prepareStep: (ctx: { stepNumber: number }) => { toolChoice?: { type: string; toolName: string } } | undefined;
    };
    expect(call.prepareStep({ stepNumber: 0 })).toBeUndefined();
    expect(call.prepareStep({ stepNumber: 36 })).toBeUndefined();
    expect(call.prepareStep({ stepNumber: 37 })).toEqual({ toolChoice: { type: 'tool', toolName: 'report_findings' } });
    expect(call.prepareStep({ stepNumber: 39 })).toEqual({ toolChoice: { type: 'tool', toolName: 'report_findings' } });
  });

  it('with an input-token budget: stops when it is spent and forces the named tool while three more steps still fit', async () => {
    generateText.mockResolvedValue({ finishReason: 'stop', totalUsage: {}, steps: [], response: { messages: [] } });
    const client = createLlmClient();
    await client.runAgentLoop({ model: MODEL, system: 's', prompt: 'p', tools: {}, maxSteps: 60, finalTool: 'report_findings', maxInputTokens: 300_000 });
    const call = generateText.mock.calls[0]?.[0] as {
      stopWhen: [unknown, (ctx: { steps: Array<{ usage: { inputTokens?: number } }> }) => boolean];
      prepareStep: (ctx: { stepNumber: number; steps: Array<{ usage: { inputTokens?: number } }> }) => unknown;
    };
    const steps = (...tokens: number[]) => tokens.map((inputTokens) => ({ usage: { inputTokens } }));
    expect(call.stopWhen[0]).toEqual({ __stopWhen: 60 });
    expect(call.stopWhen[1]({ steps: steps(100_000, 150_000) })).toBe(false);
    expect(call.stopWhen[1]({ steps: steps(100_000, 150_000, 50_000) })).toBe(true);
    // 3 steps of 20k still fit after 100k + 20k = 120k of 300k; with 40k steps (100k + 40k + 3 × 40k = 260k) too.
    expect(call.prepareStep({ stepNumber: 2, steps: steps(100_000, 20_000) })).toBeUndefined();
    expect(call.prepareStep({ stepNumber: 2, steps: steps(100_000, 40_000) })).toBeUndefined();
    // 50k steps: 50k × 3 spent + 3 more = 300k: forced now, with room for a rejection and its fix.
    expect(call.prepareStep({ stepNumber: 3, steps: steps(50_000, 50_000, 50_000) })).toEqual({ toolChoice: { type: 'tool', toolName: 'report_findings' } });
    expect(call.prepareStep({ stepNumber: 2, steps: steps(100_000, 140_000) })).toEqual({ toolChoice: { type: 'tool', toolName: 'report_findings' } });
    expect(call.prepareStep({ stepNumber: 57, steps: steps(1_000) })).toEqual({ toolChoice: { type: 'tool', toolName: 'report_findings' } });
  });

  it('omits prepareStep when no finalTool is set', async () => {
    generateText.mockResolvedValue({ finishReason: 'stop', totalUsage: {}, steps: [], response: { messages: [] } });
    const client = createLlmClient();
    await client.runAgentLoop({ model: MODEL, system: 's', prompt: 'p', tools: {}, maxSteps: 5 });
    const call = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.prepareStep).toBeUndefined();
  });
});

describe('createLlmClient().generateObject', () => {
  const schema = z.object({ answer: z.number() });

  it('rewrites AI_NoObjectGeneratedError into actionable INVALID_OBJECT feedback with the zod issues', async () => {
    const sdkError = Object.assign(new Error('No object generated: response did not match schema.'), {
      name: 'AI_NoObjectGeneratedError',
      cause: {
        message: 'Type validation failed',
        cause: {
          issues: [
            { path: ['assertions', 0, 'kind'], message: 'Invalid enum value' },
            { path: ['code'], message: 'Required' },
          ],
        },
      },
    });
    generateText.mockRejectedValue(sdkError);
    const client = createLlmClient();
    const rejection = await client
      .generateObject({ model: MODEL, messages: [], schema })
      .then(() => undefined)
      .catch((err: Error) => err);
    expect(rejection?.message).toContain('INVALID_OBJECT');
    expect(rejection?.message).toContain('assertions.0.kind: Invalid enum value');
    expect(rejection?.message).toContain('code: Required');
    expect(rejection?.cause).toBe(sdkError);
  });

  it('falls back to the cause message when no zod issues are attached (JSON parse failure)', async () => {
    generateText.mockRejectedValue(
      Object.assign(new Error('No object generated.'), {
        name: 'AI_NoObjectGeneratedError',
        cause: { message: 'JSON parsing failed: unexpected end of input' },
      }),
    );
    const client = createLlmClient();
    await expect(client.generateObject({ model: MODEL, messages: [], schema })).rejects.toThrow(
      /INVALID_OBJECT.*JSON parsing failed/s,
    );
  });

  it('rethrows unrelated errors untouched', async () => {
    generateText.mockRejectedValue(new Error('ECONNRESET'));
    const client = createLlmClient();
    await expect(client.generateObject({ model: MODEL, messages: [], schema })).rejects.toThrow('ECONNRESET');
  });

  it('returns the structured output and usage', async () => {
    generateText.mockResolvedValue({
      finishReason: 'stop',
      totalUsage: { inputTokens: 5, outputTokens: 6 },
      output: { answer: 42 },
    });
    const client = createLlmClient();
    const signal = new AbortController().signal;
    const result = await client.generateObject({
      model: MODEL,
      messages: [{ role: 'user', content: 'hi' }],
      schema,
      maxOutputTokens: 1000,
      signal,
    });
    expect(result.object).toEqual({ answer: 42 });
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 6 });
    const call = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.maxOutputTokens).toBe(1000);
    // the caller signal is merged with the hang-breaker timeout
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
    expect((call.abortSignal as AbortSignal).aborted).toBe(false);
  });

  it('omits maxOutputTokens and signal when not provided', async () => {
    generateText.mockResolvedValue({
      finishReason: 'stop',
      totalUsage: { inputTokens: 1, outputTokens: 1 },
      output: { answer: 1 },
    });
    const client = createLlmClient();
    await client.generateObject({ model: MODEL, messages: [], schema });
    const call = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('maxOutputTokens' in call).toBe(false);
    expect(call.abortSignal).toBeInstanceOf(AbortSignal); // timeout signal is always attached
  });

  it('throws GenerationRefusedError on a content filter', async () => {
    generateText.mockResolvedValue({
      finishReason: 'content-filter',
      totalUsage: {},
      output: undefined,
    });
    const client = createLlmClient();
    await expect(
      client.generateObject({ model: MODEL, messages: [], schema }),
    ).rejects.toThrow(GenerationRefusedError);
  });

  it('throws OUTPUT_TRUNCATED when the model hit the token limit', async () => {
    generateText.mockResolvedValue({
      finishReason: 'length',
      totalUsage: {},
      output: undefined,
    });
    const client = createLlmClient();
    await expect(
      client.generateObject({ model: MODEL, messages: [], schema }),
    ).rejects.toThrow(/OUTPUT_TRUNCATED/);
  });
});

describe('createLlmClient().runAgentLoop when a model ignores the forced final tool', () => {
  it('ends the loop normally with the tokens and conversation so far', async () => {
    generateText.mockImplementation(async (args: { onStepFinish: (s: unknown) => Promise<void> }) => {
      await args.onStepFinish({
        usage: { inputTokens: 40, outputTokens: 5 },
        response: { messages: [{ role: 'assistant', content: 'exploring' }] },
      });
      throw Object.assign(new Error("Model response did not contain a call to the required tool 'report_findings'."), {
        name: 'AI_ToolChoiceViolationError',
      });
    });
    const result = await createLlmClient().runAgentLoop({
      model: MODEL,
      system: 's',
      prompt: 'p',
      tools: {},
      maxSteps: 10,
      finalTool: 'report_findings',
    });
    expect(result).toEqual({
      usage: { inputTokens: 40, outputTokens: 5 },
      steps: 1,
      messages: [
        { role: 'user', content: 'p' },
        { role: 'assistant', content: 'exploring' },
      ],
    });
  });

  it('rethrows any other failure with the tokens already spent attached', async () => {
    generateText.mockImplementation(async (args: { onStepFinish: (s: unknown) => Promise<void> }) => {
      await args.onStepFinish({ usage: { inputTokens: 7, outputTokens: 3 }, response: { messages: [] } });
      throw new Error('overloaded');
    });
    const err = await createLlmClient()
      .runAgentLoop({ model: MODEL, system: 's', prompt: 'p', tools: {}, maxSteps: 10, finalTool: 'report_findings' })
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('overloaded');
    expect(usageOf(err)).toEqual({ inputTokens: 7, outputTokens: 3 });
  });
});

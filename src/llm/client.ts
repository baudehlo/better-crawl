import {
  generateText,
  Output,
  stepCountIs,
  ToolChoiceViolationError,
  type LanguageModel,
  type ModelMessage,
  type StepResult,
  type ToolSet,
} from 'ai';
import type { z } from 'zod';
import { GenerationRefusedError } from '../errors.js';

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AgentLoopOptions {
  model: LanguageModel;
  system: string;
  /** The opening user prompt — or, to continue an earlier loop, its whole conversation in `messages`. */
  prompt?: string;
  messages?: ModelMessage[];
  tools: ToolSet;
  maxSteps: number;
  onStepFinish?: (step: StepResult<ToolSet>) => void | Promise<void>;
  signal?: AbortSignal;
  /**
   * Force this tool on the loop's last few steps. For loops whose only valid
   * exit is a specific tool (the scout's report_findings), this stops a model
   * from exploring right through its budget and never reporting.
   */
  finalTool?: string;
  /**
   * Input-token budget for the whole loop (summed over steps; every step
   * re-sends the conversation, so this grows with steps × pages read). The
   * loop stops once it is spent, and finalTool is forced once it has room for
   * only a few more steps (budgetNearlySpent).
   */
  maxInputTokens?: number;
}

/** How many trailing steps get the forced finalTool (room for one rejection + fix). */
const FINAL_TOOL_FORCED_STEPS = 3;

function inputTokensSpent(steps: ReadonlyArray<{ usage: { inputTokens?: number | undefined } }>): number {
  return steps.reduce((sum, step) => sum + (step.usage.inputTokens ?? 0), 0);
}

/**
 * finalTool is forced once the budget has room for only FINAL_TOOL_FORCED_STEPS more steps the size of the
 * last one (every step re-sends the conversation, so the next is at least as big): the report, a rejection
 * and its fix. A fixed share of the budget left one step for a scout whose steps were 50k tokens each.
 */
function budgetNearlySpent(steps: ReadonlyArray<{ usage: { inputTokens?: number | undefined } }>, maxInputTokens: number): boolean {
  const lastStep = steps.at(-1)?.usage.inputTokens ?? 0;
  return inputTokensSpent(steps) + FINAL_TOOL_FORCED_STEPS * lastStep >= maxInputTokens;
}

export interface AgentLoopResult {
  usage: LlmUsage;
  steps: number;
  /** The whole conversation: the opening prompt (or given messages) and every response message. */
  messages: ModelMessage[];
}

/** Tokens an LLM call spent before it failed, when the error carries them (see withUsage). */
export function usageOf(err: unknown): LlmUsage | undefined {
  const usage = (err as { usage?: unknown } | null)?.usage;
  if (usage === null || typeof usage !== 'object') return undefined;
  return toUsage(usage as { inputTokens?: number; outputTokens?: number });
}

function withUsage(err: unknown, usage: LlmUsage): unknown {
  if (err !== null && typeof err === 'object' && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
    (err as { usage?: LlmUsage }).usage = usage;
  }
  return err;
}

export interface ObjectCallOptions<T> {
  model: LanguageModel;
  messages: ModelMessage[];
  schema: z.ZodType<T>;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/**
 * Thin adapter over the Vercel AI SDK so the scout/codegen/heal layers depend
 * on one small interface — and tests can inject a scripted fake.
 */
export interface LlmClient {
  /**
   * Tool-use agent loop; runs until the model stops calling tools or maxSteps. Returns the conversation so a caller
   * can continue it. A model that ignores a forced finalTool ends the loop normally (the caller checks the outcome).
   */
  runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult>;
  /** One structured-output call returning a schema-validated object. */
  generateObject<T>(opts: ObjectCallOptions<T>): Promise<{ object: T; usage: LlmUsage }>;
}

function toUsage(usage: { inputTokens?: number | undefined; outputTokens?: number | undefined }): LlmUsage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  };
}

// A stalled connection must become a failure, never a hang — a hung LLM call
// blocks the whole generation (and, in serial-queue hosts, everything behind
// it). Structured-output calls are a single request; the agent loop spans many
// steps, so its budget is much larger. Both merge with the caller's signal.
const OBJECT_CALL_TIMEOUT_MS = 10 * 60_000;
const AGENT_LOOP_TIMEOUT_MS = 45 * 60_000;

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Anthropic-specific niceties (prompt caching, jsonTool structured-output mode)
 * are passed via providerOptions — other providers simply ignore them.
 */
const ANTHROPIC_PROVIDER_OPTIONS = {
  anthropic: {
    cacheControl: { type: 'ephemeral' as const },
    structuredOutputMode: 'jsonTool' as const,
  },
};

export function createLlmClient(): LlmClient {
  return {
    async runAgentLoop(opts) {
      const opening: ModelMessage[] = opts.messages ?? [{ role: 'user', content: opts.prompt ?? '' }];
      // Kept per step, so a failed or cut-short loop still reports what it spent and said.
      const spent: LlmUsage = { inputTokens: 0, outputTokens: 0 };
      let responseMessages: ModelMessage[] = [];
      let steps = 0;
      let result: Awaited<ReturnType<typeof generateText>> | undefined;
      try {
        result = await generateText({
          model: opts.model,
          maxRetries: 3,
          system: opts.system,
          messages: opening,
          tools: opts.tools,
          toolChoice: 'auto',
          stopWhen:
            opts.maxInputTokens !== undefined
              ? [stepCountIs(opts.maxSteps), ({ steps }) => inputTokensSpent(steps) >= (opts.maxInputTokens as number)]
              : stepCountIs(opts.maxSteps),
          abortSignal: withTimeout(opts.signal, AGENT_LOOP_TIMEOUT_MS),
          onStepFinish: async (step) => {
            steps += 1;
            spent.inputTokens += step.usage.inputTokens ?? 0;
            spent.outputTokens += step.usage.outputTokens ?? 0;
            responseMessages = step.response.messages;
            await opts.onStepFinish?.(step);
          },
          ...(opts.finalTool !== undefined
            ? {
                prepareStep: ({ stepNumber, steps }: { stepNumber: number; steps: ReadonlyArray<{ usage: { inputTokens?: number | undefined } }> }) =>
                  stepNumber >= opts.maxSteps - FINAL_TOOL_FORCED_STEPS ||
                  (opts.maxInputTokens !== undefined && budgetNearlySpent(steps, opts.maxInputTokens))
                    ? { toolChoice: { type: 'tool' as const, toolName: opts.finalTool as string } }
                    : undefined,
              }
            : {}),
          providerOptions: {
            anthropic: { cacheControl: { type: 'ephemeral' as const } },
          },
        });
      } catch (err) {
        // Models that reject forced tool use (e.g. claude-sonnet-5-5) get the final tool offered with 'auto'; when
        // they answer in text instead, the SDK throws. That ends the loop like any other stop: the caller sees no
        // accepted final call and can continue the conversation.
        if (opts.finalTool === undefined || !ToolChoiceViolationError.isInstance(err)) throw withUsage(err, spent);
      }
      if (result?.finishReason === 'content-filter') {
        throw withUsage(new GenerationRefusedError('content filter triggered during the scout phase'), spent);
      }
      return {
        usage: result ? toUsage(result.totalUsage) : spent,
        steps: result ? result.steps.length : steps,
        messages: [...opening, ...(result ? result.response.messages : responseMessages)],
      };
    },

    async generateObject(opts) {
      let result: Awaited<ReturnType<typeof generateText>> & { output?: unknown };
      try {
        result = await generateText({
          model: opts.model,
          maxRetries: 3,
          messages: opts.messages,
          output: Output.object({ schema: opts.schema }),
          ...(opts.maxOutputTokens !== undefined ? { maxOutputTokens: opts.maxOutputTokens } : {}),
          abortSignal: withTimeout(opts.signal, OBJECT_CALL_TIMEOUT_MS),
          providerOptions: ANTHROPIC_PROVIDER_OPTIONS,
        });
      } catch (err) {
        // The SDK's schema-mismatch error is generic; repair turns need the
        // actual issues or the model just fails the same way again.
        if (err instanceof Error && err.name === 'AI_NoObjectGeneratedError') {
          const invalid = invalidObjectError(err);
          const spent = usageOf(err);
          throw spent ? withUsage(invalid, spent) : invalid;
        }
        throw err;
      }
      if (result.finishReason === 'content-filter') {
        throw withUsage(new GenerationRefusedError('content filter triggered during code generation'), toUsage(result.totalUsage));
      }
      if (result.finishReason === 'length') {
        throw withUsage(
          new Error(
            'OUTPUT_TRUNCATED: the model hit the output-token limit before finishing — ' +
              'generate shorter code and lean on the ctx helpers',
          ),
          toUsage(result.totalUsage),
        );
      }
      return { object: result.output as never, usage: toUsage(result.totalUsage) };
    },
  };
}

/**
 * Distill an AI_NoObjectGeneratedError into feedback a repair turn can act on.
 * The zod issues live at err.cause (TypeValidationError) → .cause (ZodError)
 * .issues; a JSON-parse failure only has a cause message. Everything is capped
 * so a giant embedded value can't blow up the conversation.
 */
function invalidObjectError(err: Error & { cause?: unknown }): Error {
  const nested = err.cause as
    | { message?: string; cause?: { issues?: Array<{ path?: Array<string | number>; message?: string }> } }
    | undefined;
  const issues = nested?.cause?.issues;
  const detail =
    Array.isArray(issues) && issues.length > 0
      ? issues
          .slice(0, 20)
          .map((issue) => `- ${(issue.path ?? []).join('.') || '(root)'}: ${issue.message ?? 'invalid'}`)
          .join('\n')
      : (nested?.message ?? err.message).slice(0, 1_500);
  return new Error(
    `INVALID_OBJECT: the response did not match the expected schema:\n${detail}`,
    { cause: err },
  );
}
